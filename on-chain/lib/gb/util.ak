use aiken/collection/list
use aiken/interval.{Finite}
use cardano/address.{Address}
use cardano/assets.{Assets, lovelace_of, quantity_of}
use cardano/transaction.{InlineDatum, Output, Transaction}
use gb/types.{AssetClass}

pub fn qty(v: Assets, ac: AssetClass) -> Int {
  quantity_of(v, ac.policy, ac.name)
}

/// Sum of `ac` paid to `addr` by outputs carrying the inline datum `tag`.
pub fn paid_tagged(
  outputs: List<Output>,
  addr: Address,
  ac: AssetClass,
  tag: ByteArray,
) -> Int {
  list.foldl(
    outputs,
    0,
    fn(o, acc) {
      if o.address == addr && o.datum == InlineDatum(tag) {
        acc + qty(o.value, ac)
      } else {
        acc
      }
    },
  )
}

/// Sum of `ac` paid to `addr` by outputs NOT carrying the inline datum `tag`
/// (so one output can never satisfy both the taker and the treasury).
pub fn paid_untagged(
  outputs: List<Output>,
  addr: Address,
  ac: AssetClass,
  tag: ByteArray,
) -> Int {
  list.foldl(
    outputs,
    0,
    fn(o, acc) {
      if o.address == addr && o.datum != InlineDatum(tag) {
        acc + qty(o.value, ac)
      } else {
        acc
      }
    },
  )
}

pub fn lovelace(o: Output) -> Int {
  lovelace_of(o.value)
}

/// Validity range lower bound as "now" (must be finite).
pub fn now_of(tx: Transaction) -> Int {
  expect Finite(n) = tx.validity_range.lower_bound.bound_type
  n
}

pub fn upper_of(tx: Transaction) -> Int {
  expect Finite(n) = tx.validity_range.upper_bound.bound_type
  n
}
