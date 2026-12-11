use aiken/fuzz
/// All amounts are integers in smallest units; `bps` = 1/10000.
pub const bps_den = 10_000

pub fn ceil_div(a: Int, b: Int) -> Int {
  ( a + b - 1 ) / b
}

/// Rounds up: always in favour of the taker / protocol, never the exerciser.
pub fn bps_ceil(amount: Int, bps: Int) -> Int {
  ceil_div(amount * bps, bps_den)
}

pub fn strike_of(debt: Int, bonus_bps: Int) -> Int {
  debt + bps_ceil(debt, bonus_bps)
}

pub fn value_in_quote(amount: Int, price_num: Int, price_den: Int) -> Int {
  amount * price_num / price_den
}

pub fn is_unhealthy(debt: Int, collateral_value: Int, threshold_bps: Int) -> Bool {
  debt * bps_den > collateral_value * threshold_bps
}

pub fn is_healthy_at_open(
  debt: Int,
  collateral_value: Int,
  threshold_bps: Int,
  margin_bps: Int,
) -> Bool {
  debt * bps_den <= collateral_value * ( threshold_bps - margin_bps )
}

test strike_rounds_up() {
  strike_of(1_000_001, 500) == 1_050_002
}

test fee_rounds_up() {
  bps_ceil(1, 200) == 1
}

test fuzz_ceil_never_below_floor(
  p via fuzz.both(fuzz.int_between(0, 1_000_000_000), fuzz.int_between(0, 10_000)),
) {
  let (a, b) = p
  bps_ceil(a, b) * bps_den >= a * b
}

test fuzz_ceil_within_one(
  p via fuzz.both(fuzz.int_between(0, 1_000_000_000), fuzz.int_between(1, 10_000)),
) {
  let (a, b) = p
  bps_ceil(a, b) * bps_den < a * b + bps_den
}

test health_boundary() {
  !is_unhealthy(80, 100, 8000) && is_unhealthy(81, 100, 8000)
}
