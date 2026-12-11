use aiken/collection/dict
use aiken/collection/list
use cardano/assets.{PolicyId, tokens}
use cardano/transaction.{OutputReference, Transaction}

/// One-shot NFT policy (used for the oracle NFT): mints exactly one token
/// named `token_name`, only in a tx that spends `utxo_ref`. Burning is allowed.
validator unique_nft(token_name: ByteArray, utxo_ref: OutputReference) {
  mint(rdmr: Int, policy_id: PolicyId, tx: Transaction) {
    expect [Pair(name, amount)] =
      tx.mint |> tokens(policy_id) |> dict.to_pairs()
    if rdmr == 0 {
      list.any(tx.inputs, fn(i) { i.output_reference == utxo_ref }) && amount == 1 && name == token_name
    } else {
      amount == -1 && name == token_name
    }
  }

  else(_) {
    fail
  }
}
