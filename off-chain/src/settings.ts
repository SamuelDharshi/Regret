import {
  type BuiltTx,
  type Data,
  deserializeAddress,
  deserializeDatum,
  type IFetcher,
  networkConfig,
  type NetworkInput,
  resolveScriptHash,
  toMeshUtxo,
  TxBuilder,
  type TxWallet,
  type UTxO,
} from "@meshsdk/core";
import {
  applyParts,
  launchParts,
  proposalTiming,
  proposeParts,
  SETTINGS_TOKEN_NAME,
  type SettingsDatum,
  type SettingsParams,
  settingsScriptAddress,
  settingsTypedScript,
} from "@contracts-library/meshjs";

import type { ChainProvider } from "./blueprint.js";
import { decodeGraceSettingsJson, type GraceParams, graceSettingsData } from "./datums.js";

// The protocol's parameters live in a contracts-library Settings UTxO. Changing
// them takes two transactions: `propose` writes the new value as pending, and
// `apply` makes it current once `applyDelay` ms have passed since the
// proposal's validity window closed - governance can never change windows or
// fees instantly. Browser-safe: no Node-only dependencies.

export const PROPOSE_TTL_MS = 180_000;

/** The chain's "now": the latest block's time (POSIX ms). */
export async function chainTime(fetcher: IFetcher): Promise<number> {
  const block = await fetcher.get("blocks/latest");
  return Number(block.time) * 1000;
}

export type SettingsDeployment = {
  seedUtxo: { txHash: string; outputIndex: number };
  /** Payment key hash allowed to propose and apply changes. */
  authKeyHash: string;
  /** Minimum ms between a proposal's validity window and its apply. */
  applyDelay: number;
};

export type SettingsRef = { policyId: string; tokenName: string; address: string };

export type SettingsState = {
  params: GraceParams;
  pending: { params: GraceParams; applyAfter: number } | null;
};

export function settingsParams(d: SettingsDeployment): SettingsParams {
  const auth = { kind: "key", hash: d.authKeyHash } as const;
  return {
    seedUtxo: d.seedUtxo,
    proposeAuth: auth,
    applyAuth: auth,
    applyDelay: d.applyDelay,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  };
}

export function settingsScriptFor(d: SettingsDeployment) {
  return settingsTypedScript(settingsParams(d));
}

export function settingsRefFor(d: SettingsDeployment, networkId: number): SettingsRef {
  const script = settingsScriptFor(d);
  return {
    policyId: resolveScriptHash(script.code, script.version),
    tokenName: SETTINGS_TOKEN_NAME,
    address: settingsScriptAddress(script, networkId),
  };
}

type PlutusJson = { constructor?: number | bigint; fields?: PlutusJson[]; int?: number | bigint };

const constrIndex = (v: PlutusJson | undefined): number | null =>
  typeof v?.constructor === "number" || typeof v?.constructor === "bigint" ? Number(v.constructor) : null;

const decodeOption = (v: PlutusJson | undefined): PlutusJson | null =>
  constrIndex(v) === 0 ? (v?.fields?.[0] ?? null) : null;

export function decodeSettings(datumCbor: string, networkId: number): { state: SettingsState; datum: SettingsDatum } {
  const json = deserializeDatum<PlutusJson>(datumCbor);
  const [current, next, nextApply] = json.fields ?? [];
  const params = decodeGraceSettingsJson(current, networkId);
  const nextValue = decodeOption(next);
  const nextApplyValue = decodeOption(nextApply);
  const pending =
    nextValue && nextApplyValue?.int !== undefined
      ? { params: decodeGraceSettingsJson(nextValue, networkId), applyAfter: Number(nextApplyValue.int) }
      : null;
  return {
    state: { params, pending },
    datum: {
      current: graceSettingsData(params),
      next: pending ? graceSettingsData(pending.params) : null,
      nextApply: pending ? pending.applyAfter : null,
    },
  };
}

export async function findSettingsUtxo(fetcher: IFetcher, s: SettingsRef): Promise<UTxO | undefined> {
  const utxos = await fetcher.fetchAddressUTxOs(s.address, s.policyId + s.tokenName);
  return utxos.find((u) => u.output.plutusData !== undefined);
}

function paymentKeyHash(address: string): string {
  const { pubKeyHash } = deserializeAddress(address);
  if (!pubKeyHash) throw new Error("The wallet's change address has no payment key");
  return pubKeyHash;
}

export type SettingsInput = {
  provider: ChainProvider;
  wallet: TxWallet;
  network: NetworkInput;
};

/** Build the (unsigned) tx that launches a Settings instance owned by the wallet's key. */
export async function launchSettings(
  input: SettingsInput & { applyDelay?: number; params: GraceParams },
): Promise<{ built: BuiltTx; deployment: SettingsDeployment }> {
  const builder = new TxBuilder({ network: input.network, provider: input.provider });
  const { utxos, changeAddress } = await builder.readPayer(input.wallet);
  const seed = utxos[0];
  if (seed === undefined) throw new Error("No UTxOs found in wallet");
  const authKeyHash = paymentKeyHash(changeAddress);
  const deployment: SettingsDeployment = {
    seedUtxo: { txHash: seed.txHash, outputIndex: seed.outputIndex },
    authKeyHash,
    applyDelay: input.applyDelay ?? 0,
  };
  const parts = launchParts({
    script: settingsScriptFor(deployment),
    seedUtxo: toMeshUtxo(seed),
    datum: { current: graceSettingsData(input.params), next: null, nextApply: null },
    applyAuth: { kind: "key", hash: authKeyHash },
    networkId: networkConfig(input.network).networkId === 1 ? 1 : 0,
  });
  const built = await builder.build(parts, { payer: input.wallet });
  return { built, deployment };
}

export class ProtocolSettings {
  readonly ref: SettingsRef;
  private readonly input: SettingsInput;
  private readonly deployment: SettingsDeployment;
  private readonly builder: TxBuilder;
  private readonly networkId: number;

  constructor(input: SettingsInput & { deployment: SettingsDeployment }) {
    this.input = input;
    this.deployment = input.deployment;
    this.networkId = networkConfig(input.network).networkId;
    this.ref = settingsRefFor(input.deployment, this.networkId);
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
  }

  async fetch(): Promise<{ utxo: UTxO; state: SettingsState; datum: SettingsDatum }> {
    const utxo = await findSettingsUtxo(this.input.provider, this.ref);
    if (utxo === undefined) {
      throw new Error(`Settings UTxO not found at ${this.ref.address}. Launch it first (\`just settings-init\`).`);
    }
    return { utxo, ...decodeSettings(utxo.output.plutusData!, this.networkId) };
  }

  async read(): Promise<SettingsState> {
    return (await this.fetch()).state;
  }

  /** Build the (unsigned) tx proposing `params`; returns the earliest time it can be applied. */
  async propose(params: GraceParams, now?: number): Promise<{ built: BuiltTx; applyAfter: number }> {
    const validFrom = now ?? (await chainTime(this.input.provider));
    const { utxo, datum } = await this.fetch();
    const timing = { validFrom, applyDelay: this.deployment.applyDelay, ttlMs: PROPOSE_TTL_MS };
    const parts = proposeParts({
      ...timing,
      script: settingsScriptFor(this.deployment),
      settingsUtxo: utxo,
      datum,
      newValue: graceSettingsData(params) as Data,
      proposeAuth: { kind: "key", hash: this.deployment.authKeyHash },
    });
    const built = await this.builder.build(parts, { payer: this.input.wallet });
    return { built, applyAfter: proposalTiming(timing).nextApply };
  }

  /** Build the (unsigned) tx making the pending proposal current. */
  async apply(now?: number): Promise<BuiltTx> {
    const validFrom = now ?? (await chainTime(this.input.provider));
    const { utxo, datum } = await this.fetch();
    const parts = applyParts({
      script: settingsScriptFor(this.deployment),
      settingsUtxo: utxo,
      datum,
      validFrom,
      applyAuth: { kind: "key", hash: this.deployment.authKeyHash },
    });
    return this.builder.build(parts, { payer: this.input.wallet });
  }
}
