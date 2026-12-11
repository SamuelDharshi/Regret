use cardano/address.{Address, Credential, Script, VerificationKey}
use cardano/assets.{Assets, add, from_lovelace, zero}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference,
}
use contracts_library/settings/types.{SettingsDatum}
use protocol_settings.{GraceParams, GraceSettings}

pub const test_settings_policy =
  #"11111111111111111111111111111111111111111111111111111111"

pub const test_settings_token_name = "settings"

pub const owner_key = #"aa000000000000000000000000000000000000000000000000000000"

pub const taker_key = #"bb000000000000000000000000000000000000000000000000000000"

pub const stranger_key =
  #"cc000000000000000000000000000000000000000000000000000000"

pub const treasury_key =
  #"dd000000000000000000000000000000000000000000000000000000"

pub fn test_ref(index: Int) -> OutputReference {
  OutputReference {
    transaction_id: #"0000000000000000000000000000000000000000000000000000000000000000",
    output_index: index,
  }
}

pub fn key_addr(h: ByteArray) -> Address {
  address.from_verification_key(h)
}

pub fn key_cred(h: ByteArray) -> Credential {
  VerificationKey(h)
}

pub fn script_addr(h: ByteArray) -> Address {
  address.from_script(h)
}

pub fn script_cred(h: ByteArray) -> Credential {
  Script(h)
}

pub fn input_at(ref: OutputReference, addr: Address, value: Assets, datum: Data) -> Input {
  Input {
    output_reference: ref,
    output: Output {
      address: addr,
      value,
      datum: InlineDatum(datum),
      reference_script: None,
    },
  }
}

pub fn plain_input(ref: OutputReference, h: ByteArray) -> Input {
  Input {
    output_reference: ref,
    output: Output {
      address: key_addr(h),
      value: zero,
      datum: NoDatum,
      reference_script: None,
    },
  }
}

pub fn out(addr: Address, value: Assets) -> Output {
  Output { address: addr, value, datum: NoDatum, reference_script: None }
}

pub fn out_d(addr: Address, value: Assets, datum: Data) -> Output {
  Output {
    address: addr,
    value,
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

pub fn default_params(pause: Bool) -> GraceParams {
  GraceParams {
    pause_protocol: pause,
    min_window_ms: 3_600_000,
    max_window_ms: 86_400_000,
    liq_bonus_bps: 500,
    buyback_fee_bps: 200,
    protocol_fee_bps: 20,
    treasury: key_addr(treasury_key),
    max_oracle_age_ms: 300_000,
  }
}

pub fn settings_input_with(params: GraceParams) -> Input {
  let current: Data = GraceSettings { params }
  Input {
    output_reference: test_ref(9),
    output: Output {
      address: address.from_script(test_settings_policy),
      value: from_lovelace(2_000_000)
        |> add(test_settings_policy, test_settings_token_name, 1),
      datum: InlineDatum(SettingsDatum { current, next: None, next_apply: None }),
      reference_script: None,
    },
  }
}

pub fn settings_input(pause_protocol: Bool) -> Input {
  settings_input_with(default_params(pause_protocol))
}
