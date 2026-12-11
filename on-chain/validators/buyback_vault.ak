use aiken/collection/list
use aiken/fuzz
use aiken/interval
use cardano/address
use cardano/assets.{AssetName, PolicyId, from_lovelace}
use cardano/transaction.{
  InlineDatum, Output, OutputReference, Transaction, find_input, placeholder,
}
use contracts_library/authorization.{is_authorized}
use gb/types.{
  AssetClass, ClaimExpired, Exercise, Extend, Liquidation, VaultDatum,
  VaultRedeemer,
}
use gb/util.{paid_tagged, paid_untagged, qty}
use helpers.{
  default_params, key_addr, key_cred, out, out_d, owner_key, plain_input,
  settings_input_with, stranger_key, taker_key, test_ref,
  test_settings_policy, test_settings_token_name, treasury_key,
}
use protocol_settings

/// Buyback Vault: holds an asset, names the one party (`right_holder`) allowed
/// to buy it back at a fixed strike before `expires_at`; afterwards the
/// `taker` claims the asset. Parameterised by the Settings instance.
validator buyback_vault(settings_policy: PolicyId, settings_token_name: AssetName) {
  spend(
    datum: Option<Data>,
    redeemer: VaultRedeemer,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(raw) = datum
    expect vd: VaultDatum = raw
    expect Some(own) = find_input(tx.inputs, own_ref)
    let own_cred = own.output.address.payment_credential
    // I4: exactly one vault input per tx (no double satisfaction).
    expect list.count(
      tx.inputs,
      fn(i) { i.output.address.payment_credential == own_cred },
    ) == 1
    let params =
      protocol_settings.read(tx, settings_policy, settings_token_name)
    when redeemer is {
      // Exercise is paused while the protocol is paused; claims never are.
      Exercise { out_ix } ->
        !params.pause_protocol && exercise(vd, out_ix, params.treasury, tx)
      ClaimExpired { out_ix } -> claim(vd, out_ix, tx)
      Extend { out_ix, new_expiry } ->
        !params.pause_protocol && extend(
          vd,
          out_ix,
          new_expiry,
          params.max_window_ms,
          own.output,
          tx,
        )
    }
  }

  else(_) {
    fail
  }
}

fn exercise(
  vd: VaultDatum,
  out_ix: Int,
  treasury: address.Address,
  tx: Transaction,
) -> Bool {
  expect Some(o) = list.at(tx.outputs, out_ix)
  let holder_ok =
    is_authorized(vd.right_holder, tx.extra_signatories, tx.withdrawals)
  // I2: strictly inside [opens_at, expires_at).
  let timing =
    interval.is_entirely_before(tx.validity_range, vd.expires_at) && interval.is_entirely_after(
      tx.validity_range,
      vd.opens_at - 1,
    )
  // I1: the asset goes only to `right_payout`.
  let asset_home =
    o.address == vd.right_payout && qty(o.value, vd.locked_asset) >= vd.locked_qty
  // I3: the taker is paid strike + fee, in a vault_id-tagged output.
  let taker_paid =
    paid_tagged(tx.outputs, vd.taker, vd.strike_asset, vd.vault_id) >= vd.strike_qty + vd.fee_qty
  let treasury_paid =
    vd.protocol_fee_qty == 0 || paid_untagged(
      tx.outputs,
      treasury,
      vd.strike_asset,
      vd.vault_id,
    ) >= vd.protocol_fee_qty
  holder_ok && timing && asset_home && taker_paid && treasury_paid
}

fn claim(vd: VaultDatum, out_ix: Int, tx: Transaction) -> Bool {
  expect Some(o) = list.at(tx.outputs, out_ix)
  is_authorized(vd.taker_cred, tx.extra_signatories, tx.withdrawals) && interval.is_entirely_after(
    tx.validity_range,
    vd.expires_at,
  ) && o.address == vd.taker && qty(o.value, vd.locked_asset) >= vd.locked_qty
}

/// P2: the taker may voluntarily lengthen the window (never beyond
/// `opens_at + max_window_ms`); everything else stays identical (I5).
fn extend(
  vd: VaultDatum,
  out_ix: Int,
  new_expiry: Int,
  max_window_ms: Int,
  own: Output,
  tx: Transaction,
) -> Bool {
  expect Some(o) = list.at(tx.outputs, out_ix)
  expect InlineDatum(raw) = o.datum
  expect nd: VaultDatum = raw
  let same_value =
    assets.lovelace_of(o.value) >= assets.lovelace_of(own.value) && qty(
      o.value,
      vd.locked_asset,
    ) >= qty(own.value, vd.locked_asset)
  is_authorized(vd.taker_cred, tx.extra_signatories, tx.withdrawals) && interval.is_entirely_before(
    tx.validity_range,
    vd.expires_at,
  ) && new_expiry > vd.expires_at && new_expiry <= vd.opens_at + max_window_ms && o.address == own.address && nd == VaultDatum { ..vd, expires_at: new_expiry } && same_value
}

// ------------------------------- TESTS ----------------------------------------

const vault_hash = #"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"

const usdm = AssetClass { policy: #"01", name: "USDM" }

const ada = AssetClass { policy: "", name: "" }

const t_open = 1_000_000

const t_exp = 5_000_000

fn vdatum() -> VaultDatum {
  VaultDatum {
    kind: Liquidation,
    right_holder: key_cred(owner_key),
    right_payout: key_addr(owner_key),
    taker: key_addr(taker_key),
    taker_cred: key_cred(taker_key),
    locked_asset: ada,
    locked_qty: 100_000_000,
    strike_asset: usdm,
    strike_qty: 50_000_000,
    fee_qty: 1_000_000,
    protocol_fee_qty: 100_000,
    opens_at: t_open,
    expires_at: t_exp,
    vault_id: #"abcd",
  }
}

fn vin(d: VaultDatum) {
  helpers.input_at(
    test_ref(0),
    address.from_script(vault_hash),
    from_lovelace(100_000_000),
    d,
  )
}

fn usd(n: Int) {
  from_lovelace(2_000_000) |> assets.add(usdm.policy, usdm.name, n)
}

/// A well-formed exercise tx. Outputs: [0] owner gets ADA, [1] taker strike
/// tagged, [2] treasury fee.
fn ex_tx(d: VaultDatum, signer: ByteArray, lo: Int, hi: Int) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [vin(d), plain_input(test_ref(1), signer)],
    reference_inputs: [settings_input_with(default_params(False))],
    outputs: [
      out(d.right_payout, from_lovelace(d.locked_qty)),
      out_d(d.taker, usd(d.strike_qty + d.fee_qty), d.vault_id),
      out(key_addr(treasury_key), usd(d.protocol_fee_qty)),
    ],
    extra_signatories: [signer],
    validity_range: interval.between(lo, hi),
  }
}

fn run(d: VaultDatum, r: VaultRedeemer, tx: Transaction) -> Bool {
  let raw: Data = d
  buyback_vault.spend(
    test_settings_policy,
    test_settings_token_name,
    Some(raw),
    r,
    test_ref(0),
    tx,
  )
}

fn cl_tx(d: VaultDatum, signer: ByteArray, lo: Int, hi: Int) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [vin(d)],
    reference_inputs: [settings_input_with(default_params(False))],
    outputs: [out(d.taker, from_lovelace(d.locked_qty))],
    extra_signatories: [signer],
    validity_range: interval.between(lo, hi),
  }
}

test exercise_ok() {
  run(vdatum(), Exercise { out_ix: 0 }, ex_tx(vdatum(), owner_key, 2_000_000, 3_000_000))
}

test exercise_after_expiry_fails() fail {
  run(vdatum(), Exercise { out_ix: 0 }, ex_tx(vdatum(), owner_key, 5_000_001, 5_100_000))
}

test exercise_straddling_expiry_fails() fail {
  run(vdatum(), Exercise { out_ix: 0 }, ex_tx(vdatum(), owner_key, 4_000_000, 6_000_000))
}

test exercise_by_stranger_fails() fail {
  run(vdatum(), Exercise { out_ix: 0 }, ex_tx(vdatum(), stranger_key, 2_000_000, 3_000_000))
}

test exercise_underpay_taker_by_one_fails() fail {
  let d = vdatum()
  let tx =
    Transaction {
      ..ex_tx(d, owner_key, 2_000_000, 3_000_000),
      outputs: [
        out(d.right_payout, from_lovelace(d.locked_qty)),
        out_d(d.taker, usd(d.strike_qty + d.fee_qty - 1), d.vault_id),
        out(key_addr(treasury_key), usd(d.protocol_fee_qty)),
      ],
    }
  run(d, Exercise { out_ix: 0 }, tx)
}

test exercise_untagged_taker_output_fails() fail {
  let d = vdatum()
  let tx =
    Transaction {
      ..ex_tx(d, owner_key, 2_000_000, 3_000_000),
      outputs: [
        out(d.right_payout, from_lovelace(d.locked_qty)),
        out(d.taker, usd(d.strike_qty + d.fee_qty)),
        out(key_addr(treasury_key), usd(d.protocol_fee_qty)),
      ],
    }
  run(d, Exercise { out_ix: 0 }, tx)
}

test exercise_asset_to_wrong_address_fails() fail {
  let d = vdatum()
  let tx =
    Transaction {
      ..ex_tx(d, owner_key, 2_000_000, 3_000_000),
      outputs: [
        out(key_addr(stranger_key), from_lovelace(d.locked_qty)),
        out_d(d.taker, usd(d.strike_qty + d.fee_qty), d.vault_id),
        out(key_addr(treasury_key), usd(d.protocol_fee_qty)),
      ],
    }
  run(d, Exercise { out_ix: 0 }, tx)
}

test exercise_missing_protocol_fee_fails() fail {
  let d = vdatum()
  let tx =
    Transaction {
      ..ex_tx(d, owner_key, 2_000_000, 3_000_000),
      outputs: [
        out(d.right_payout, from_lovelace(d.locked_qty)),
        out_d(d.taker, usd(d.strike_qty + d.fee_qty), d.vault_id),
      ],
    }
  run(d, Exercise { out_ix: 0 }, tx)
}

test exercise_treasury_cannot_share_taker_output_fails() fail {
  // treasury == taker: the single tagged output must not pay both.
  let d = VaultDatum { ..vdatum(), taker: key_addr(treasury_key), taker_cred: key_cred(treasury_key) }
  let tx =
    Transaction {
      ..ex_tx(d, owner_key, 2_000_000, 3_000_000),
      outputs: [
        out(d.right_payout, from_lovelace(d.locked_qty)),
        out_d(d.taker, usd(d.strike_qty + d.fee_qty), d.vault_id),
      ],
    }
  run(d, Exercise { out_ix: 0 }, tx)
}

test exercise_two_vaults_in_one_tx_fails() fail {
  let d = vdatum()
  let second =
    helpers.input_at(test_ref(5), address.from_script(vault_hash), from_lovelace(100_000_000), d)
  let base = ex_tx(d, owner_key, 2_000_000, 3_000_000)
  run(d, Exercise { out_ix: 0 }, Transaction { ..base, inputs: [vin(d), second] })
}

test exercise_while_paused_fails() fail {
  let d = vdatum()
  let tx =
    Transaction {
      ..ex_tx(d, owner_key, 2_000_000, 3_000_000),
      reference_inputs: [settings_input_with(default_params(True))],
    }
  run(d, Exercise { out_ix: 0 }, tx)
}

test exercise_missing_settings_fails() fail {
  let d = vdatum()
  let tx = Transaction { ..ex_tx(d, owner_key, 2_000_000, 3_000_000), reference_inputs: [] }
  run(d, Exercise { out_ix: 0 }, tx)
}

test exercise_unbounded_range_fails() fail {
  let d = vdatum()
  let tx = Transaction { ..ex_tx(d, owner_key, 2_000_000, 3_000_000), validity_range: interval.after(2_000_000) }
  run(d, Exercise { out_ix: 0 }, tx)
}

test claim_ok() {
  run(vdatum(), ClaimExpired { out_ix: 0 }, cl_tx(vdatum(), taker_key, 5_000_001, 5_100_000))
}

test claim_before_expiry_fails() fail {
  run(vdatum(), ClaimExpired { out_ix: 0 }, cl_tx(vdatum(), taker_key, 4_000_000, 4_500_000))
}

test claim_by_non_taker_fails() fail {
  run(vdatum(), ClaimExpired { out_ix: 0 }, cl_tx(vdatum(), stranger_key, 5_001_000, 5_100_000))
}

test claim_to_wrong_address_fails() fail {
  let d = vdatum()
  let tx = Transaction { ..cl_tx(d, taker_key, 5_001_000, 5_100_000), outputs: [out(key_addr(stranger_key), from_lovelace(d.locked_qty))] }
  run(d, ClaimExpired { out_ix: 0 }, tx)
}

test claim_while_paused_ok() {
  let d = vdatum()
  let tx = Transaction { ..cl_tx(d, taker_key, 5_001_000, 5_100_000), reference_inputs: [settings_input_with(default_params(True))] }
  run(d, ClaimExpired { out_ix: 0 }, tx)
}

test claim_missing_settings_fails() fail {
  let d = vdatum()
  let tx = Transaction { ..cl_tx(d, taker_key, 5_001_000, 5_100_000), reference_inputs: [] }
  run(d, ClaimExpired { out_ix: 0 }, tx)
}

fn ext_tx(d: VaultDatum, nd: VaultDatum, signer: ByteArray) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [vin(d)],
    reference_inputs: [settings_input_with(default_params(False))],
    outputs: [out_d(address.from_script(vault_hash), from_lovelace(100_000_000), nd)],
    extra_signatories: [signer],
    validity_range: interval.between(2_000_000, 3_000_000),
  }
}

test extend_ok() {
  let d = vdatum()
  run(d, Extend { out_ix: 0, new_expiry: 6_000_000 }, ext_tx(d, VaultDatum { ..d, expires_at: 6_000_000 }, taker_key))
}

test extend_beyond_max_window_fails() fail {
  let d = vdatum()
  let far = t_open + 86_400_001
  run(d, Extend { out_ix: 0, new_expiry: far }, ext_tx(d, VaultDatum { ..d, expires_at: far }, taker_key))
}

test extend_by_owner_fails() fail {
  let d = vdatum()
  run(d, Extend { out_ix: 0, new_expiry: 6_000_000 }, ext_tx(d, VaultDatum { ..d, expires_at: 6_000_000 }, owner_key))
}

test extend_changing_strike_fails() fail {
  let d = vdatum()
  run(d, Extend { out_ix: 0, new_expiry: 6_000_000 }, ext_tx(d, VaultDatum { ..d, expires_at: 6_000_000, strike_qty: 1 }, taker_key))
}

test extend_shortening_fails() fail {
  let d = vdatum()
  run(d, Extend { out_ix: 0, new_expiry: 4_000_000 }, ext_tx(d, VaultDatum { ..d, expires_at: 4_000_000 }, taker_key))
}

// I2 as a property: for any time, exactly one of exercise / claim timing holds.
test prop_exactly_one_branch_valid(
  t via fuzz.int_between(1_000_000, 9_000_000),
) {
  let d = vdatum()
  let ex = interval.is_entirely_before(interval.between(t, t + 1000), d.expires_at)
  let cl = interval.is_entirely_after(interval.between(t, t + 1000), d.expires_at)
  // a range straddling expiry validates neither; otherwise exactly one.
  let straddles = t <= d.expires_at && t + 1000 >= d.expires_at
  if straddles {
    !ex && !cl
  } else {
    ex != cl
  }
}

// I3 as a property: any strike/fee paid exactly meets the requirement; one less never does.
test prop_underpay_never_passes(
  s via fuzz.both(fuzz.int_between(1, 1_000_000_000), fuzz.int_between(0, 1_000_000)),
) {
  let (strike, fee) = s
  let d = VaultDatum { ..vdatum(), strike_qty: strike, fee_qty: fee, protocol_fee_qty: 0 }
  let ok = Transaction { ..ex_tx(d, owner_key, 2_000_000, 3_000_000), outputs: [out(d.right_payout, from_lovelace(d.locked_qty)), out_d(d.taker, usd(strike + fee), d.vault_id)] }
  let bad = Transaction { ..ok, outputs: [out(d.right_payout, from_lovelace(d.locked_qty)), out_d(d.taker, usd(strike + fee - 1), d.vault_id)] }
  run(d, Exercise { out_ix: 0 }, ok) && !run_bool(d, bad)
}

fn run_bool(d: VaultDatum, tx: Transaction) -> Bool {
  // evaluate without aborting: exercise() returns Bool, only the surrounding
  // `expect`s can abort, and they all hold for `tx`.
  exercise(d, 0, key_addr(treasury_key), tx)
}

