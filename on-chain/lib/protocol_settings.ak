use cardano/address.{Address}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{Transaction}
use contracts_library/settings/utils.{get_settings_datum}

// Protocol parameters live in the contracts-library Settings UTxO (its datum's
// `current` field). Changes go through the library's propose -> wait
// `applyDelay` -> apply flow, so windows and fees can never change instantly.
// The Settings validator itself ships precompiled in `@contracts-library/meshjs`.

pub type GraceParams {
  pause_protocol: Bool,
  min_window_ms: Int,
  max_window_ms: Int,
  liq_bonus_bps: Int,
  buyback_fee_bps: Int,
  protocol_fee_bps: Int,
  treasury: Address,
  max_oracle_age_ms: Int,
}

/// Single-field record => `Constr(0, [_])`, the shape `settings_typed` needs.
pub type GraceSettings {
  params: GraceParams,
}

/// `settings_policy` / `settings_token_name` must come from validator
/// parameters, never from a datum or redeemer.
pub fn read(
  tx: Transaction,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) -> GraceParams {
  let datum = get_settings_datum(tx, settings_policy, settings_token_name)
  expect s: GraceSettings = datum.current
  s.params
}
