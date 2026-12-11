import {
  type Data,
  deserializeDatum,
  mConStr,
  mConStr0,
  mConStr1,
  pubKeyAddress,
  scriptAddress,
  serializeAddressObj,
} from "@meshsdk/core";
import { addressToData } from "@contracts-library/meshjs";

// Plutus-data encoders/decoders for every on-chain type. Constructor order
// mirrors on-chain/lib/gb/types.ak and lib/protocol_settings.ak exactly.

export type AssetClass = { policy: string; name: string };
export const ADA: AssetClass = { policy: "", name: "" };

export type Credential = { kind: "key" | "script"; hash: string };

export type VaultKind = "Liquidation" | "RegretSale";

export type VaultDatum = {
  kind: VaultKind;
  rightHolder: Credential;
  rightPayout: string; // bech32
  taker: string; // bech32
  takerCred: Credential;
  lockedAsset: AssetClass;
  lockedQty: bigint;
  strikeAsset: AssetClass;
  strikeQty: bigint;
  feeQty: bigint;
  protocolFeeQty: bigint;
  opensAt: number;
  expiresAt: number;
  vaultId: string;
};

export type OracleDatum = {
  asset: AssetClass;
  quote: AssetClass;
  priceNum: bigint;
  priceDen: bigint;
  updatedAt: number;
};

export type LoanDatum = {
  owner: Credential;
  ownerAddr: string;
  collateralLovelace: bigint;
  debtUsdm: bigint;
  liqThresholdBps: bigint;
  loanId: string;
};

export type MarketDatum = { kind: "Pool" } | { kind: "Loan"; loan: LoanDatum };

export type GraceParams = {
  pauseProtocol: boolean;
  minWindowMs: number;
  maxWindowMs: number;
  liqBonusBps: number;
  buybackFeeBps: number;
  protocolFeeBps: number;
  treasury: string; // bech32
  maxOracleAgeMs: number;
};

// ---------------------------------------------------------------- encoders

export const bool = (b: boolean): Data => (b ? mConStr1([]) : mConStr0([]));
export const credData = (c: Credential): Data => (c.kind === "key" ? mConStr0([c.hash]) : mConStr1([c.hash]));
export const assetClassData = (a: AssetClass): Data => mConStr0([a.policy, a.name]);

export const vaultDatumData = (d: VaultDatum): Data =>
  mConStr0([
    d.kind === "Liquidation" ? mConStr0([]) : mConStr1([]),
    credData(d.rightHolder),
    addressToData(d.rightPayout),
    addressToData(d.taker),
    credData(d.takerCred),
    assetClassData(d.lockedAsset),
    d.lockedQty,
    assetClassData(d.strikeAsset),
    d.strikeQty,
    d.feeQty,
    d.protocolFeeQty,
    d.opensAt,
    d.expiresAt,
    d.vaultId,
  ]);

export const exerciseRedeemer = (outIx: number): Data => mConStr0([outIx]);
export const claimRedeemer = (outIx: number): Data => mConStr1([outIx]);
export const extendRedeemer = (outIx: number, newExpiry: number): Data => mConStr(2, [outIx, newExpiry]);

export const oracleDatumData = (d: OracleDatum): Data =>
  mConStr0([assetClassData(d.asset), assetClassData(d.quote), d.priceNum, d.priceDen, d.updatedAt]);
export const oracleUpdateRedeemer = (outIx: number): Data => mConStr0([outIx]);

export const loanDatumData = (d: LoanDatum): Data =>
  mConStr0([credData(d.owner), addressToData(d.ownerAddr), d.collateralLovelace, d.debtUsdm, d.liqThresholdBps, d.loanId]);
export const poolDatumData = (): Data => mConStr0([]);
export const marketLoanDatumData = (d: LoanDatum): Data => mConStr1([loanDatumData(d)]);

export const borrowRedeemer = (pool: number, loan: number): Data => mConStr(0, [pool, loan]);
export const supplyRedeemer = (out: number): Data => mConStr(1, [out]);
export const withdrawRedeemer = (): Data => mConStr(2, []);
export const repayRedeemer = (pool: number, owner: number): Data => mConStr(3, [pool, owner]);
export const addCollateralRedeemer = (out: number): Data => mConStr(4, [out]);
export const liquidateRedeemer = (vault: number, pool: number): Data => mConStr(5, [vault, pool]);

export const graceParamsData = (p: GraceParams): Data =>
  mConStr0([
    bool(p.pauseProtocol),
    p.minWindowMs,
    p.maxWindowMs,
    p.liqBonusBps,
    p.buybackFeeBps,
    p.protocolFeeBps,
    addressToData(p.treasury),
    p.maxOracleAgeMs,
  ]);

/** GraceSettings { params } — a single-field record, `Constr(0, [_])`, as `settings_typed` requires. */
export const graceSettingsData = (p: GraceParams): Data => mConStr0([graceParamsData(p)]);

// ---------------------------------------------------------------- decoders

type J = any; // deserializeDatum's JSON form: {constructor, fields} | {int} | {bytes} | {list}

const ctor = (j: J): number => Number(j.constructor);
const fld = (j: J, i: number): J => j.fields[i];
const int = (j: J): bigint => BigInt(j.int);
const bytes = (j: J): string => j.bytes;

function decCred(j: J): Credential {
  return { kind: ctor(j) === 0 ? "key" : "script", hash: bytes(fld(j, 0)) };
}

function decAsset(j: J): AssetClass {
  return { policy: bytes(fld(j, 0)), name: bytes(fld(j, 1)) };
}

/** Plutus Address -> bech32 for the given network id. */
export function decAddress(j: J, networkId: number): string {
  const pay = decCred(fld(j, 0));
  const stakeOpt = fld(j, 1);
  let stake: string | undefined;
  let stakeIsScript = false;
  if (ctor(stakeOpt) === 0) {
    const inline = fld(stakeOpt, 0); // Inline(cred)
    const sc = decCred(fld(inline, 0));
    stake = sc.hash;
    stakeIsScript = sc.kind === "script";
  }
  const obj =
    pay.kind === "key"
      ? pubKeyAddress(pay.hash, stake, stakeIsScript)
      : scriptAddress(pay.hash, stake, stakeIsScript);
  return serializeAddressObj(obj, networkId);
}

export function decodeVaultDatum(cbor: string, networkId: number): VaultDatum {
  const j = deserializeDatum<J>(cbor);
  return {
    kind: ctor(fld(j, 0)) === 0 ? "Liquidation" : "RegretSale",
    rightHolder: decCred(fld(j, 1)),
    rightPayout: decAddress(fld(j, 2), networkId),
    taker: decAddress(fld(j, 3), networkId),
    takerCred: decCred(fld(j, 4)),
    lockedAsset: decAsset(fld(j, 5)),
    lockedQty: int(fld(j, 6)),
    strikeAsset: decAsset(fld(j, 7)),
    strikeQty: int(fld(j, 8)),
    feeQty: int(fld(j, 9)),
    protocolFeeQty: int(fld(j, 10)),
    opensAt: Number(int(fld(j, 11))),
    expiresAt: Number(int(fld(j, 12))),
    vaultId: bytes(fld(j, 13)),
  };
}

export function decodeOracleDatum(cbor: string): OracleDatum {
  const j = deserializeDatum<J>(cbor);
  return {
    asset: decAsset(fld(j, 0)),
    quote: decAsset(fld(j, 1)),
    priceNum: int(fld(j, 2)),
    priceDen: int(fld(j, 3)),
    updatedAt: Number(int(fld(j, 4))),
  };
}

export function decodeMarketDatum(cbor: string, networkId: number): MarketDatum {
  const j = deserializeDatum<J>(cbor);
  if (ctor(j) === 0) return { kind: "Pool" };
  const l = fld(j, 0);
  return {
    kind: "Loan",
    loan: {
      owner: decCred(fld(l, 0)),
      ownerAddr: decAddress(fld(l, 1), networkId),
      collateralLovelace: int(fld(l, 2)),
      debtUsdm: int(fld(l, 3)),
      liqThresholdBps: int(fld(l, 4)),
      loanId: bytes(fld(l, 5)),
    },
  };
}

/** Decode the `current` field (GraceSettings) of a Settings datum value given as JSON. */
export function decodeGraceSettingsJson(current: J, networkId: number): GraceParams {
  const p = fld(current, 0);
  return {
    pauseProtocol: ctor(fld(p, 0)) === 1,
    minWindowMs: Number(int(fld(p, 1))),
    maxWindowMs: Number(int(fld(p, 2))),
    liqBonusBps: Number(int(fld(p, 3))),
    buybackFeeBps: Number(int(fld(p, 4))),
    protocolFeeBps: Number(int(fld(p, 5))),
    treasury: decAddress(fld(p, 6), networkId),
    maxOracleAgeMs: Number(int(fld(p, 7))),
  };
}

// ---------------------------------------------------------------- math (mirrors on-chain/lib/gb/math.ak)

export const BPS = 10_000n;
export const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;
export const bpsCeil = (amount: bigint, bps: bigint): bigint => ceilDiv(amount * bps, BPS);
export const strikeOf = (debt: bigint, bonusBps: bigint): bigint => debt + bpsCeil(debt, bonusBps);
export const valueInQuote = (amount: bigint, num: bigint, den: bigint): bigint => (amount * num) / den;
export const isUnhealthy = (debt: bigint, collateralValue: bigint, thresholdBps: bigint): boolean =>
  debt * BPS > collateralValue * thresholdBps;
