use aiken/collection/list
use cardano/assets.{AssetName, PolicyId, has_nft_strict}
use cardano/transaction.{InlineDatum, Transaction}
use gb/types.{OracleDatum}

/// Read the oracle from the reference input holding the oracle NFT and reject
/// it when stale: `now - updated_at > max_age_ms` (now = validity lower bound).
pub fn read_fresh(
  tx: Transaction,
  oracle_policy: PolicyId,
  oracle_name: AssetName,
  now: Int,
  max_age_ms: Int,
) -> OracleDatum {
  let input =
    list.expect_find(
      tx.reference_inputs,
      fn(i) { has_nft_strict(i.output.value, oracle_policy, oracle_name) },
    )
  expect InlineDatum(raw) = input.output.datum
  expect d: OracleDatum = raw
  expect d.price_den > 0
  expect d.price_num > 0
  expect now - d.updated_at <= max_age_ms
  d
}
