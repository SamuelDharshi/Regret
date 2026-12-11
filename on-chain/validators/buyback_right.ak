use aiken/collection/dict
use aiken/collection/list
use cardano/address.{Script}
use cardano/assets.{PolicyId, tokens}
use cardano/transaction.{InlineDatum, Transaction}
use gb/types.{VaultDatum}

/// Informational "right" NFT (wallet-visible receipt of a buyback right).
/// Mint: exactly 1, named `vault_id`, only in a tx that creates a vault output
/// at `vault_script_hash` carrying that vault_id, and the NFT must be paid to
/// that vault's `right_payout`. Burn: always allowed (it confers no authority;
/// the right itself is the vault's `right_holder` credential).
validator buyback_right(vault_script_hash: ByteArray) {
  mint(rdmr: Int, policy_id: PolicyId, tx: Transaction) {
    expect [Pair(name, amount)] =
      tx.mint |> tokens(policy_id) |> dict.to_pairs()
    if rdmr == 0 {
      expect Some(vo) =
        list.find(
          tx.outputs,
          fn(o) { o.address.payment_credential == Script(vault_script_hash) },
        )
      expect InlineDatum(raw) = vo.datum
      expect vd: VaultDatum = raw
      amount == 1 && name == vd.vault_id && list.any(
        tx.outputs,
        fn(o) {
          o.address == vd.right_payout && assets.quantity_of(o.value, policy_id, name) == 1
        },
      )
    } else {
      amount == -1
    }
  }

  else(_) {
    fail
  }
}
