use aiken/interval
use cardano/address
use cardano/assets.{from_lovelace}
use gb/types.{AssetClass}
use helpers.{input_at, out_d, owner_key, stranger_key, test_ref}
use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}
use cardano/assets.{AssetName, PolicyId, has_nft_strict}
use cardano/transaction.{
  InlineDatum, OutputReference, Transaction, find_input, placeholder,
}
use gb/types.{OracleDatum, OracleRedeemer, Update}
use gb/util.{now_of, upper_of}

/// Price feed for the ADA/USDM market, operated by `oracle_key`.
/// This is a self-operated oracle (no external oracle network is integrated);
/// swapping in Charli3/Orcfax only changes `gb/oracle.read_fresh`.
validator price_oracle(
  oracle_key: VerificationKeyHash,
  oracle_policy: PolicyId,
  oracle_name: AssetName,
) {
  spend(
    datum: Option<Data>,
    redeemer: OracleRedeemer,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(_) = datum
    let Update { out_ix } = redeemer
    expect Some(own) = find_input(tx.inputs, own_ref)
    expect Some(out) = list.at(tx.outputs, out_ix)
    expect InlineDatum(raw) = out.datum
    expect nd: OracleDatum = raw
    let lo = now_of(tx)
    let hi = upper_of(tx)
    list.has(tx.extra_signatories, oracle_key) && out.address == own.output.address && has_nft_strict(
      out.value,
      oracle_policy,
      oracle_name,
    ) && out.reference_script == None && nd.price_num > 0 && nd.price_den > 0 && nd.updated_at >= lo && nd.updated_at <= hi
  }

  else(_) {
    fail
  }
}


// ------------------------------- TESTS ----------------------------------------


const o_hash = #"0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a"

fn od(p: Int, at: Int) -> OracleDatum {
  OracleDatum {
    asset: AssetClass { policy: "", name: "" },
    quote: AssetClass { policy: #"01", name: "USDM" },
    price_num: p,
    price_den: 1_000_000,
    updated_at: at,
  }
}

fn nft() {
  from_lovelace(2_000_000) |> assets.add(#"02", "oracle", 1)
}

fn utx(signer: ByteArray, value, at: Int) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [input_at(test_ref(0), address.from_script(o_hash), nft(), od(500_000, 0))],
    outputs: [out_d(address.from_script(o_hash), value, od(300_000, at))],
    extra_signatories: [signer],
    validity_range: interval.between(1000, 2000),
  }
}

fn urun(tx: Transaction) -> Bool {
  let raw: Data = od(500_000, 0)
  price_oracle.spend(owner_key, #"02", "oracle", Some(raw), Update { out_ix: 0 }, test_ref(0), tx)
}

test oracle_update_ok() {
  urun(utx(owner_key, nft(), 1500))
}

test oracle_update_unsigned_fails() fail {
  urun(utx(stranger_key, nft(), 1500))
}

test oracle_nft_not_continued_fails() fail {
  urun(utx(owner_key, from_lovelace(2_000_000), 1500))
}

test oracle_timestamp_outside_range_fails() fail {
  urun(utx(owner_key, nft(), 9999))
}
