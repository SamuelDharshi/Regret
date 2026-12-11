import type { IFetcher, ISubmitter } from "@meshsdk/core";

import { bundledBlueprint } from "./blueprint.generated.js";

/** Plutus language version the on-chain validators are compiled to. */
export const LANGUAGE_VERSION = "V3" as const;

/** The fields of the CIP-57 blueprint (`plutus.json`) this library reads. */
export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

/** The blueprint inlined at build time, or null if none was bundled. */
export { bundledBlueprint };

/** Reads the chain and submits transactions (Blockfrost, Koios, Yaci, ... providers are both). */
export type ChainProvider = IFetcher & ISubmitter;

/** Compiled code of `<validator>.<purpose>`, independent of the module (file) name. */
export function findValidator(blueprint: Blueprint, suffix: string): string {
  const v = blueprint.validators.find((x) => x.title === suffix || x.title.endsWith(`.${suffix}`));
  if (!v) {
    const known = blueprint.validators.map((x) => x.title).join(", ");
    throw new Error(`Validator "${suffix}" not found in blueprint. Available: ${known}`);
  }
  return v.compiledCode;
}

export type GraceValidators = {
  buybackVault: string;
  buybackRight: string;
  priceOracle: string;
  lendingMarket: string;
  uniqueNft: string;
  usdmToken: string;
};

export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

export function getBundledValidators(): GraceValidators {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint was bundled into this build. Build the on-chain component " +
        "(its `just build` writes ../blueprint/plutus.json), then run the off-chain build.",
    );
  }
  const b = bundledBlueprint;
  return {
    buybackVault: findValidator(b, "buyback_vault.spend"),
    buybackRight: findValidator(b, "buyback_right.mint"),
    priceOracle: findValidator(b, "price_oracle.spend"),
    lendingMarket: findValidator(b, "lending_market.spend"),
    uniqueNft: findValidator(b, "unique_nft.mint"),
    usdmToken: findValidator(b, "usdm_token.mint"),
  };
}
