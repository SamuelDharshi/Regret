use cardano/address.{Address, Credential}
use cardano/assets.{AssetName, PolicyId}

/// ("", "") = ADA.
pub type AssetClass {
  policy: PolicyId,
  name: AssetName,
}

pub type VaultKind {
  Liquidation
  RegretSale
}

/// Datum of a Buyback Vault UTxO (inline datum, required).
pub type VaultDatum {
  kind: VaultKind,
  right_holder: Credential,
  right_payout: Address,
  taker: Address,
  taker_cred: Credential,
  locked_asset: AssetClass,
  locked_qty: Int,
  strike_asset: AssetClass,
  strike_qty: Int,
  fee_qty: Int,
  protocol_fee_qty: Int,
  opens_at: Int,
  expires_at: Int,
  vault_id: ByteArray,
}

pub type VaultRedeemer {
  Exercise { out_ix: Int }
  ClaimExpired { out_ix: Int }
  Extend { out_ix: Int, new_expiry: Int }
}

/// Price oracle datum. value_in_quote(amount) = amount * price_num / price_den.
pub type OracleDatum {
  asset: AssetClass,
  quote: AssetClass,
  price_num: Int,
  price_den: Int,
  updated_at: Int,
}

pub type OracleRedeemer {
  Update { out_ix: Int }
}

pub type LoanDatum {
  owner: Credential,
  owner_addr: Address,
  collateral_lovelace: Int,
  debt_usdm: Int,
  liq_threshold_bps: Int,
  loan_id: ByteArray,
}

/// The lending market script holds both the liquidity pool and the loans.
pub type MarketDatum {
  Pool
  Loan(LoanDatum)
}

pub type MarketRedeemer {
  Borrow { pool_out_ix: Int, loan_out_ix: Int }
  Supply { out_ix: Int }
  Withdraw
  Repay { pool_out_ix: Int, owner_out_ix: Int }
  AddCollateral { out_ix: Int }
  Liquidate { vault_out_ix: Int, pool_out_ix: Int }
}
