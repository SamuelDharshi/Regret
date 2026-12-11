import {
  applyParamsToScript,
  mConStr0,
  type PlutusScript,
  resolvePlutusScriptAddress,
  resolveScriptHash,
  stringToHex,
} from "@meshsdk/core";

import { getBundledValidators, LANGUAGE_VERSION } from "./blueprint.js";
import { type SettingsDeployment, settingsRefFor, type SettingsRef } from "./settings.js";

/**
 * Everything needed to re-derive every script of one Regret deployment.
 * It names only public chain data (seed UTxOs, key hashes, parameters).
 */
export type Deployment = {
  network: string;
  settings: SettingsDeployment;
  /** Payment key hash of the market/oracle operator (also the USDM minter). */
  adminKeyHash: string;
  /** Set by `oracle-init`; the market scripts depend on it. */
  oracle?: { seedUtxo: { txHash: string; outputIndex: number }; tokenName: string };
  /** Liquidation threshold of the market, bps of collateral value (8000 = 80%). */
  liqThresholdBps: number;
  /** Grace window the market gives every liquidated borrower (ms). */
  windowMs: number;
};

export const USDM_NAME_HEX = stringToHex("USDM");
export const ORACLE_NAME_HEX = stringToHex("GB-ORACLE");

export type Script = PlutusScript & { hash: string; address: string };

export type Scripts = {
  settings: SettingsRef;
  usdm: Script & { policyId: string; unit: string };
  oracle?: Script & { nft: Script & { policyId: string; unit: string } };
  vault: Script;
  right: Script & { policyId: string };
  market?: Script;
};

function mk(code: string, networkId: number): Script {
  const script: PlutusScript = { code, version: LANGUAGE_VERSION };
  return { ...script, hash: resolveScriptHash(code, LANGUAGE_VERSION), address: resolvePlutusScriptAddress(script, networkId) };
}

export function deriveScripts(d: Deployment, networkId: number): Scripts {
  const v = getBundledValidators();
  const settings = settingsRefFor(d.settings, networkId);

  const usdmS = mk(applyParamsToScript(v.usdmToken, [d.adminKeyHash]), networkId);
  const usdm = { ...usdmS, policyId: usdmS.hash, unit: usdmS.hash + USDM_NAME_HEX };

  const vault = mk(applyParamsToScript(v.buybackVault, [settings.policyId, settings.tokenName]), networkId);
  const rightS = mk(applyParamsToScript(v.buybackRight, [vault.hash]), networkId);
  const right = { ...rightS, policyId: rightS.hash };

  let oracle: Scripts["oracle"];
  let market: Scripts["market"];
  if (d.oracle) {
    const nftS = mk(
      applyParamsToScript(v.uniqueNft, [d.oracle.tokenName, mConStr0([d.oracle.seedUtxo.txHash, d.oracle.seedUtxo.outputIndex])]),
      networkId,
    );
    const nft = { ...nftS, policyId: nftS.hash, unit: nftS.hash + d.oracle.tokenName };
    const oracleS = mk(applyParamsToScript(v.priceOracle, [d.adminKeyHash, nft.policyId, d.oracle.tokenName]), networkId);
    oracle = { ...oracleS, nft };
    market = mk(
      applyParamsToScript(v.lendingMarket, [
        d.adminKeyHash,
        settings.policyId,
        settings.tokenName,
        nft.policyId,
        d.oracle.tokenName,
        usdm.policyId,
        USDM_NAME_HEX,
        vault.hash,
        d.liqThresholdBps,
        d.windowMs,
      ]),
      networkId,
    );
  }
  return { settings, usdm, oracle, vault, right, market };
}
