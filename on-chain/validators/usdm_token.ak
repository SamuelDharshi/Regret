use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}
use cardano/assets.{PolicyId}
use cardano/transaction.{Transaction}

/// Testnet stablecoin ("USDM", 6 decimals) used as the market's debt asset.
/// It is a real native token on-chain; only `minter` may mint or burn.
validator usdm_token(minter: VerificationKeyHash) {
  mint(_rdmr: Data, _policy_id: PolicyId, tx: Transaction) {
    list.has(tx.extra_signatories, minter)
  }

  else(_) {
    fail
  }
}
