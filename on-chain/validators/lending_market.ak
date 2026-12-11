use aiken/cbor
use aiken/collection/list
use aiken/crypto.{VerificationKeyHash, blake2b_256}
use aiken/interval
use cardano/address.{Address, Script}
use cardano/assets.{AssetName, PolicyId, from_lovelace, lovelace_of}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, find_input, placeholder,
}
use contracts_library/authorization.{is_authorized}
use gb/math.{
  bps_ceil, is_healthy_at_open, is_unhealthy, strike_of, value_in_quote,
}
use gb/oracle
use gb/types.{
  AddCollateral, AssetClass, Borrow, Liquidate, Liquidation, Loan, LoanDatum,
  MarketDatum, MarketRedeemer, OracleDatum, Pool, Repay, Supply, VaultDatum,
  Withdraw,
}
use gb/util.{now_of, qty, upper_of}
use helpers.{
  default_params, input_at, key_addr, key_cred, out, out_d, owner_key,
  plain_input, settings_input_with, taker_key, test_ref, test_settings_policy,
  test_settings_token_name,
}
use protocol_settings

/// Widest validity range a liquidation may use; bounds how far "now" (the
/// lower bound) can lag the real time, so the grace window can't be shortened.
const max_range_ms = 300_000

/// Opening margin: a new loan must be at least this many bps below threshold.
const open_margin_bps = 1_000

/// Single-market lending: ADA collateral, USDM debt. One script holds both the
/// liquidity pool and the loans. Liquidation never seizes collateral outright:
/// it moves it into a Buyback Vault with a grace window for the borrower.
validator lending_market(
  admin: VerificationKeyHash,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
  oracle_policy: PolicyId,
  oracle_name: AssetName,
  usdm_policy: PolicyId,
  usdm_name: AssetName,
  vault_hash: ByteArray,
  liq_threshold_bps: Int,
  window_ms: Int,
) {
  spend(
    datum: Option<Data>,
    redeemer: MarketRedeemer,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(raw) = datum
    expect md: MarketDatum = raw
    expect Some(own) = find_input(tx.inputs, own_ref)
    let own_addr = own.output.address
    let cred = own_addr.payment_credential
    // Exactly one market input per tx (no double satisfaction of pool/vault outputs).
    expect list.count(
      tx.inputs,
      fn(i) { i.output.address.payment_credential == cred },
    ) == 1
    let usdm = AssetClass { policy: usdm_policy, name: usdm_name }
    when (md, redeemer) is {
      (Pool, Supply { out_ix }) -> {
        expect Some(o) = list.at(tx.outputs, out_ix)
        is_pool_out(o, own_addr) && lovelace_of(o.value) >= lovelace_of(own.output.value) && qty(o.value, usdm) >= qty(own.output.value, usdm)
      }
      (Pool, Withdraw) -> list.has(tx.extra_signatories, admin)
      (Pool, Borrow { pool_out_ix, loan_out_ix }) ->
        borrow(
          own,
          own_ref,
          pool_out_ix,
          loan_out_ix,
          tx,
          usdm,
          settings_policy,
          settings_token_name,
          oracle_policy,
          oracle_name,
          liq_threshold_bps,
        )
      (Loan(ld), Repay { pool_out_ix, owner_out_ix }) -> {
        expect Some(po) = list.at(tx.outputs, pool_out_ix)
        expect Some(oo) = list.at(tx.outputs, owner_out_ix)
        is_authorized(ld.owner, tx.extra_signatories, tx.withdrawals) && is_pool_out(po, own_addr) && qty(po.value, usdm) >= ld.debt_usdm && oo.address == ld.owner_addr && lovelace_of(oo.value) >= ld.collateral_lovelace
      }
      (Loan(ld), AddCollateral { out_ix }) -> {
        expect Some(o) = list.at(tx.outputs, out_ix)
        expect InlineDatum(rawn) = o.datum
        expect nm: MarketDatum = rawn
        expect Loan(nl) = nm
        // Anyone may top up; nothing else about the loan may change.
        o.address == own_addr && nl == LoanDatum {
          ..ld,
          collateral_lovelace: nl.collateral_lovelace,
        } && nl.collateral_lovelace > ld.collateral_lovelace && lovelace_of(o.value) >= nl.collateral_lovelace
      }
      (Loan(ld), Liquidate { vault_out_ix, pool_out_ix }) ->
        liquidate(
          ld,
          own_addr,
          own_ref,
          vault_out_ix,
          pool_out_ix,
          tx,
          usdm,
          settings_policy,
          settings_token_name,
          oracle_policy,
          oracle_name,
          vault_hash,
          liq_threshold_bps,
          window_ms,
        )
      _ -> False
    }
  }

  else(_) {
    fail
  }
}

fn is_pool_out(o: Output, own_addr: Address) -> Bool {
  expect InlineDatum(raw) = o.datum
  expect m: MarketDatum = raw
  o.address == own_addr && m == Pool
}

fn id_of(ref: OutputReference) -> ByteArray {
  blake2b_256(cbor.serialise(ref))
}

fn borrow(
  pool_in: Input,
  own_ref: OutputReference,
  pool_out_ix: Int,
  loan_out_ix: Int,
  tx: Transaction,
  usdm: AssetClass,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
  oracle_policy: PolicyId,
  oracle_name: AssetName,
  threshold: Int,
) -> Bool {
  let params = protocol_settings.read(tx, settings_policy, settings_token_name)
  let now = now_of(tx)
  expect upper_of(tx) - now <= max_range_ms
  let price =
    oracle.read_fresh(tx, oracle_policy, oracle_name, now, params.max_oracle_age_ms)
  expect Some(po) = list.at(tx.outputs, pool_out_ix)
  expect Some(lo) = list.at(tx.outputs, loan_out_ix)
  expect InlineDatum(raw) = lo.datum
  expect m: MarketDatum = raw
  expect Loan(ld) = m
  let cv =
    value_in_quote(ld.collateral_lovelace, price.price_num, price.price_den)
  let pool_ok =
    is_pool_out(po, pool_in.output.address) && lovelace_of(po.value) >= lovelace_of(
      pool_in.output.value,
    ) && qty(po.value, usdm) + ld.debt_usdm >= qty(pool_in.output.value, usdm)
  let loan_ok =
    lo.address == pool_in.output.address && lovelace_of(lo.value) >= ld.collateral_lovelace && ld.debt_usdm > 0 && ld.collateral_lovelace > 0 && ld.liq_threshold_bps == threshold && ld.loan_id == id_of(
      own_ref,
    ) && ld.owner_addr.payment_credential == ld.owner && is_authorized(
      ld.owner,
      tx.extra_signatories,
      tx.withdrawals,
    ) && is_healthy_at_open(ld.debt_usdm, cv, threshold, open_margin_bps)
  let paid =
    list.foldl(
      tx.outputs,
      0,
      fn(o, acc) {
        if o.address == ld.owner_addr {
          acc + qty(o.value, usdm)
        } else {
          acc
        }
      },
    )
  pool_ok && loan_ok && paid >= ld.debt_usdm
}

fn liquidate(
  ld: LoanDatum,
  own_addr: Address,
  own_ref: OutputReference,
  vault_out_ix: Int,
  pool_out_ix: Int,
  tx: Transaction,
  usdm: AssetClass,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
  oracle_policy: PolicyId,
  oracle_name: AssetName,
  vault_hash: ByteArray,
  threshold: Int,
  window_ms: Int,
) -> Bool {
  let params = protocol_settings.read(tx, settings_policy, settings_token_name)
  let now = now_of(tx)
  expect upper_of(tx) - now <= max_range_ms
  expect window_ms >= params.min_window_ms && window_ms <= params.max_window_ms
  let price =
    oracle.read_fresh(tx, oracle_policy, oracle_name, now, params.max_oracle_age_ms)
  let cv =
    value_in_quote(ld.collateral_lovelace, price.price_num, price.price_den)
  expect is_unhealthy(ld.debt_usdm, cv, threshold)
  expect Some(po) = list.at(tx.outputs, pool_out_ix)
  expect Some(vo) = list.at(tx.outputs, vault_out_ix)
  // Liquidator repays the full debt into the pool.
  let pool_ok = is_pool_out(po, own_addr) && qty(po.value, usdm) >= ld.debt_usdm
  // The full collateral goes to a Buyback Vault - nowhere else.
  expect InlineDatum(rawv) = vo.datum
  expect got: VaultDatum = rawv
  let strike = strike_of(ld.debt_usdm, params.liq_bonus_bps)
  let expected =
    VaultDatum {
      kind: Liquidation,
      right_holder: ld.owner,
      right_payout: ld.owner_addr,
      taker: got.taker,
      taker_cred: got.taker_cred,
      locked_asset: AssetClass { policy: "", name: "" },
      locked_qty: ld.collateral_lovelace,
      strike_asset: usdm,
      strike_qty: strike,
      fee_qty: bps_ceil(strike, params.buyback_fee_bps),
      protocol_fee_qty: bps_ceil(strike, params.protocol_fee_bps),
      opens_at: now,
      expires_at: now + window_ms,
      vault_id: id_of(own_ref),
    }
  let vault_ok =
    vo.address.payment_credential == Script(vault_hash) && lovelace_of(vo.value) >= ld.collateral_lovelace && got == expected && got.taker.payment_credential == got.taker_cred && is_authorized(
      got.taker_cred,
      tx.extra_signatories,
      tx.withdrawals,
    )
  pool_ok && vault_ok
}

// ------------------------------- TESTS ----------------------------------------

const vault_hash = #"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"

const market_hash = #"ffffffffffffffffffffffffffffffffffffffffffffffffffffffff"

const o_pol = #"02"

const o_name = "oracle"

const u_pol = #"01"

const u_name = "USDM"

const usdm = AssetClass { policy: u_pol, name: u_name }

const ada = AssetClass { policy: "", name: "" }

const now0 = 10_000_000

fn maddr() -> Address {
  address.from_script(market_hash)
}

fn oracle_ref(price_num: Int, updated_at: Int) -> Input {
  let d =
    OracleDatum {
      asset: ada,
      quote: usdm,
      price_num,
      price_den: 1_000_000,
      updated_at,
    }
  input_at(
    test_ref(7),
    address.from_script(#"0a"),
    from_lovelace(2_000_000) |> assets.add(o_pol, o_name, 1),
    d,
  )
}

fn usd(n: Int) {
  from_lovelace(2_000_000) |> assets.add(u_pol, u_name, n)
}

// 1000 ADA collateral, 400 USDM debt, threshold 80%.
fn loan() -> LoanDatum {
  LoanDatum {
    owner: key_cred(owner_key),
    owner_addr: key_addr(owner_key),
    collateral_lovelace: 1_000_000_000,
    debt_usdm: 400_000_000,
    liq_threshold_bps: 8000,
    loan_id: #"00",
  }
}

fn loan_in(ld: LoanDatum) -> Input {
  let m: Data = Loan(ld)
  input_at(test_ref(0), maddr(), from_lovelace(ld.collateral_lovelace), m)
}

fn vault_datum_for(ld: LoanDatum) -> VaultDatum {
  let strike = strike_of(ld.debt_usdm, 500)
  VaultDatum {
    kind: Liquidation,
    right_holder: ld.owner,
    right_payout: ld.owner_addr,
    taker: key_addr(taker_key),
    taker_cred: key_cred(taker_key),
    locked_asset: ada,
    locked_qty: ld.collateral_lovelace,
    strike_asset: usdm,
    strike_qty: strike,
    fee_qty: bps_ceil(strike, 200),
    protocol_fee_qty: bps_ceil(strike, 20),
    opens_at: now0,
    expires_at: now0 + 3_600_000,
    vault_id: id_of(test_ref(0)),
  }
}

fn liq_tx(ld: LoanDatum, vd: VaultDatum, price_num: Int, updated_at: Int) -> Transaction {
  let pool: Data = Pool
  Transaction {
    ..placeholder,
    inputs: [loan_in(ld), plain_input(test_ref(1), taker_key)],
    reference_inputs: [settings_input_with(default_params(False)), oracle_ref(price_num, updated_at)],
    outputs: [
      out_d(address.from_script(vault_hash), from_lovelace(ld.collateral_lovelace), vd),
      out_d(maddr(), usd(ld.debt_usdm), pool),
    ],
    extra_signatories: [taker_key],
    validity_range: interval.between(now0, now0 + 120_000),
  }
}

fn run_liq(ld: LoanDatum, tx: Transaction) -> Bool {
  run_liq_w(ld, tx, 3_600_000)
}

fn run_liq_w(ld: LoanDatum, tx: Transaction, w: Int) -> Bool {
  let raw: Data = Loan(ld)
  lending_market.spend(
    owner_key,
    test_settings_policy,
    test_settings_token_name,
    o_pol,
    o_name,
    u_pol,
    u_name,
    vault_hash,
    8000,
    w,
    Some(raw),
    Liquidate { vault_out_ix: 0, pool_out_ix: 1 },
    test_ref(0),
    tx,
  )
}

// price 0.30 USDM/ADA -> collateral worth 300 < 400/0.8 -> unhealthy
test liquidate_unhealthy_ok() {
  let ld = loan()
  run_liq(ld, liq_tx(ld, vault_datum_for(ld), 300_000, now0 - 1000))
}

test liquidate_healthy_fails() fail {
  let ld = loan()
  run_liq(ld, liq_tx(ld, vault_datum_for(ld), 600_000, now0 - 1000))
}

test liquidate_stale_oracle_fails() fail {
  let ld = loan()
  run_liq(ld, liq_tx(ld, vault_datum_for(ld), 300_000, now0 - 400_000))
}

test liquidate_collateral_not_to_vault_fails() fail {
  let ld = loan()
  let tx = liq_tx(ld, vault_datum_for(ld), 300_000, now0 - 1000)
  let bad =
    Transaction {
      ..tx,
      outputs: [
        out(key_addr(taker_key), from_lovelace(ld.collateral_lovelace)),
        out_d(maddr(), usd(ld.debt_usdm), Pool),
      ],
    }
  run_liq(ld, bad)
}

test liquidate_wrong_strike_fails() fail {
  let ld = loan()
  let vd = VaultDatum { ..vault_datum_for(ld), strike_qty: 1 }
  run_liq(ld, liq_tx(ld, vd, 300_000, now0 - 1000))
}

test liquidate_short_expiry_fails() fail {
  let ld = loan()
  let vd = VaultDatum { ..vault_datum_for(ld), expires_at: now0 + 1 }
  run_liq(ld, liq_tx(ld, vd, 300_000, now0 - 1000))
}

test liquidate_not_repaying_pool_fails() fail {
  let ld = loan()
  let tx = liq_tx(ld, vault_datum_for(ld), 300_000, now0 - 1000)
  let bad =
    Transaction {
      ..tx,
      outputs: [
        out_d(address.from_script(vault_hash), from_lovelace(ld.collateral_lovelace), vault_datum_for(ld)),
        out_d(maddr(), usd(ld.debt_usdm - 1), Pool),
      ],
    }
  run_liq(ld, bad)
}

test liquidate_wrong_owner_in_vault_fails() fail {
  let ld = loan()
  let vd = VaultDatum { ..vault_datum_for(ld), right_holder: key_cred(taker_key) }
  run_liq(ld, liq_tx(ld, vd, 300_000, now0 - 1000))
}

test liquidate_unsigned_taker_fails() fail {
  let ld = loan()
  let tx = liq_tx(ld, vault_datum_for(ld), 300_000, now0 - 1000)
  run_liq(ld, Transaction { ..tx, extra_signatories: [] })
}

test liquidate_window_below_min_fails() fail {
  let ld = loan()
  let vd = VaultDatum { ..vault_datum_for(ld), expires_at: now0 + 1_000 }
  run_liq_w(ld, liq_tx(ld, vd, 300_000, now0 - 1000), 1_000)
}

test liquidate_window_above_max_fails() fail {
  let ld = loan()
  let vd = VaultDatum { ..vault_datum_for(ld), expires_at: now0 + 90_000_000 }
  run_liq_w(ld, liq_tx(ld, vd, 300_000, now0 - 1000), 90_000_000)
}

test liquidate_wide_range_fails() fail {
  let ld = loan()
  let tx = liq_tx(ld, vault_datum_for(ld), 300_000, now0 - 1000)
  run_liq(ld, Transaction { ..tx, validity_range: interval.between(now0, now0 + 5_000_000) })
}

test borrow_ok() {
  let pool: Data = Pool
  let pool_in = input_at(test_ref(0), maddr(), usd(1_000_000_000), pool)
  let ld =
    LoanDatum {
      owner: key_cred(owner_key),
      owner_addr: key_addr(owner_key),
      collateral_lovelace: 1_000_000_000,
      debt_usdm: 300_000_000,
      liq_threshold_bps: 8000,
      loan_id: id_of(test_ref(0)),
    }
  let lm: Data = Loan(ld)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [pool_in, plain_input(test_ref(1), owner_key)],
      reference_inputs: [settings_input_with(default_params(False)), oracle_ref(500_000, now0 - 1000)],
      outputs: [
        out_d(maddr(), usd(700_000_000), pool),
        out_d(maddr(), from_lovelace(1_000_000_000), lm),
        out(key_addr(owner_key), usd(300_000_000)),
      ],
      extra_signatories: [owner_key],
      validity_range: interval.between(now0, now0 + 120_000),
    }
  let raw: Data = Pool
  lending_market.spend(
    owner_key, test_settings_policy, test_settings_token_name, o_pol, o_name,
    u_pol, u_name, vault_hash, 8000, 3_600_000, Some(raw),
    Borrow { pool_out_ix: 0, loan_out_ix: 1 }, test_ref(0), tx,
  )
}

test borrow_over_ltv_fails() fail {
  let pool: Data = Pool
  let pool_in = input_at(test_ref(0), maddr(), usd(1_000_000_000), pool)
  let ld =
    LoanDatum {
      owner: key_cred(owner_key),
      owner_addr: key_addr(owner_key),
      collateral_lovelace: 1_000_000_000,
      debt_usdm: 390_000_000,
      liq_threshold_bps: 8000,
      loan_id: id_of(test_ref(0)),
    }
  let lm: Data = Loan(ld)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [pool_in, plain_input(test_ref(1), owner_key)],
      reference_inputs: [settings_input_with(default_params(False)), oracle_ref(500_000, now0 - 1000)],
      outputs: [
        out_d(maddr(), usd(610_000_000), pool),
        out_d(maddr(), from_lovelace(1_000_000_000), lm),
        out(key_addr(owner_key), usd(390_000_000)),
      ],
      extra_signatories: [owner_key],
      validity_range: interval.between(now0, now0 + 120_000),
    }
  let raw: Data = Pool
  lending_market.spend(
    owner_key, test_settings_policy, test_settings_token_name, o_pol, o_name,
    u_pol, u_name, vault_hash, 8000, 3_600_000, Some(raw),
    Borrow { pool_out_ix: 0, loan_out_ix: 1 }, test_ref(0), tx,
  )
}

// Cross-check with Mesh's `resolveDataHash(mConStr0([txHash, ix]))` (golden value
// computed off-chain), so loan/vault ids agree between on- and off-chain code.
test id_matches_offchain_derivation() {
  id_of(test_ref(0)) == #"a2e5e227858e84f1a8f9b0c1246e6cbc9336d707d43ba43d0e1cb7c51c45f4c9"
}
