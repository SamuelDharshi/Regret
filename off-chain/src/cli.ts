import { type BuiltTx, mConStr0, resolveDataHash, type UTxO, output } from "@meshsdk/core";

import { hasBundledBlueprint } from "./blueprint.js";
import { type GraceParams } from "./datums.js";
import { Grace } from "./grace.js";
import { runKeeper } from "./keeper.js";
import { regretSell, signBoth } from "./regret.js";
import {
  createGraceFromEnv,
  createWalletFromEnv,
  deploymentFile,
  type GraceEnv,
  loadDeployment,
  loadEnv,
  type Role,
  resolveNetwork,
  saveDeployment,
  topupOnDevnet,
  waitForTx,
  waitUntil,
} from "./node.js";
import { type Deployment, USDM_NAME_HEX } from "./scripts.js";
import { chainTime, launchSettings } from "./settings.js";

// Runnable entry point (`npm start`, the Justfile recipes). Every command
// submits a real transaction to the configured chain (preprod by default).
//
//   settings-init [applyDelayMs] [--min-window ms --max-window ms --window ms
//                  --threshold bps --bonus bps --fee bps --protocol-fee bps --oracle-age ms]
//   propose / apply                     (change Settings: same flags as settings-init)
//   send <role> <ada> [usdm]            operator -> role wallet
//   usdm-mint <usdm>                    mint testnet USDM to the operator
//   oracle-init <price> | oracle-set <price>   (price = USDM per 1 ADA, e.g. 0.50)
//   pool-init <usdm>
//   borrow <ada> <usdm>                 (--as borrower)
//   loans | vaults | status
//   repay <txhash#ix>                   (--as borrower)
//   liquidate <txhash#ix>               (--as liquidator)
//   exercise <txhash#ix>                (--as borrower)
//   claim <txhash#ix> | extend <txhash#ix> <newExpiryMs>   (--as liquidator)
//   regret-sell <ada> <priceUsdm> <premiumUsdm> <windowMs>   (--as borrower = seller; market maker = MNEMONIC_MARKETMAKER)
//   keeper [intervalMs]                 (--as liquidator)
// Global: --as operator|borrower|liquidator|marketmaker

const argv = process.argv.slice(2);
const flags = new Map<string, string>();
const pos: string[] = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i].startsWith("--")) flags.set(argv[i].slice(2), argv[++i] ?? "");
  else pos.push(argv[i]);
}
const role = (flags.get("as") ?? "operator") as Role;

const units = (x: string): bigint => BigInt(Math.round(Number(x) * 1_000_000));
const fmt = (n: bigint): string => `${n / 1_000_000n}.${(n % 1_000_000n).toString().padStart(6, "0")}`;

function requireEnv(r: Role = role): GraceEnv {
  if (!hasBundledBlueprint()) throw new Error("No blueprint bundled. Build on-chain first: just -f ../on-chain/Justfile build");
  const env = loadEnv(r);
  if (!env.ok) throw new Error(`Missing required configuration: ${env.missing.join(", ")}. See .env.example.`);
  return env.env;
}

async function ctx(r: Role = role) {
  const env = requireEnv(r);
  const deployment = loadDeployment(env.network);
  if (!deployment) throw new Error(`No ${deploymentFile(env.network)}. Run settings-init first.`);
  return { env, ...(await createGraceFromEnv({ env, deployment })) };
}

async function send(built: BuiltTx, provider: Parameters<typeof waitForTx>[0], address: string): Promise<string> {
  await built.sign();
  await built.submit();
  await waitForTx(provider, built.txHash, address);
  return built.txHash;
}

function paramsFromFlags(base?: GraceParams, treasury?: string): GraceParams {
  const n = (k: string, d: number) => (flags.has(k) ? Number(flags.get(k)) : d);
  return {
    pauseProtocol: flags.get("pause") === "true" ? true : (base?.pauseProtocol ?? false),
    minWindowMs: n("min-window", base?.minWindowMs ?? 3_600_000),
    maxWindowMs: n("max-window", base?.maxWindowMs ?? 86_400_000),
    liqBonusBps: n("bonus", base?.liqBonusBps ?? 500),
    buybackFeeBps: n("fee", base?.buybackFeeBps ?? 200),
    protocolFeeBps: n("protocol-fee", base?.protocolFeeBps ?? 20),
    treasury: flags.get("treasury") ?? base?.treasury ?? treasury!,
    maxOracleAgeMs: n("oracle-age", base?.maxOracleAgeMs ?? 300_000),
  };
}

function parseRef(s: string, utxos: UTxO[]): UTxO {
  const [h, i] = s.split("#");
  const u = utxos.find((x) => x.input.txHash === h && x.input.outputIndex === Number(i ?? 0));
  if (!u) throw new Error(`UTxO ${s} not found`);
  return u;
}

const json = (o: unknown) => JSON.stringify(o, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2);

async function settingsInit(): Promise<void> {
  const env = requireEnv();
  const { wallet, provider } = await createWalletFromEnv(env);
  const address = await wallet.getChangeAddress();
  if (await topupOnDevnet(provider, address, "10000")) console.log(`Funded ${address.slice(0, 20)}… from the devnet faucet.`);
  const params = paramsFromFlags(undefined, address);
  const { built, deployment: settings } = await launchSettings({
    provider,
    wallet,
    network: await resolveNetwork(env, provider),
    applyDelay: Number(pos[1] ?? 3_600_000),
    params,
  });
  const txHash = await send(built, provider, address);
  const deployment: Deployment = {
    network: env.network,
    settings,
    adminKeyHash: settings.authKeyHash,
    liqThresholdBps: Number(flags.get("threshold") ?? 8000),
    windowMs: Number(flags.get("window") ?? params.minWindowMs),
  };
  saveDeployment(deployment);
  console.log(`Settings launched in ${txHash}\nSaved ${deploymentFile(env.network)}`);
}

async function main(): Promise<void> {
  const cmd = pos[0];
  switch (cmd) {
    case undefined:
    case "status": {
      if (!hasBundledBlueprint()) return console.log("No blueprint bundled. Build on-chain first.");
      const env = loadEnv(role);
      if (!env.ok) return console.log(`Set: ${env.missing.join(", ")} (see .env.example)`);
      const d = loadDeployment(env.env.network);
      if (!d) return console.log("No deployment yet. Run: settings-init");
      const { grace } = await ctx();
      console.log(`network ${d.network}\nwallet  ${await grace.address()}`);
      const st = await grace.settings.read();
      console.log(`settings ${json(st)}`);
      console.log(`addresses\n  vault   ${grace.scripts.vault.address}\n  market  ${grace.scripts.market?.address ?? "(run oracle-init)"}\n  oracle  ${grace.scripts.oracle?.address ?? "-"}`);
      return;
    }
    case "settings-init":
      return settingsInit();
    case "propose": {
      const { grace, provider, wallet } = await ctx();
      const cur = (await grace.settings.read()).params;
      const { built, applyAfter } = await grace.settings.propose(paramsFromFlags(cur));
      console.log(`proposed in ${await send(built, provider, await wallet.getChangeAddress())}; applicable after ${new Date(applyAfter).toISOString()}`);
      return;
    }
    case "apply": {
      const { grace, provider, wallet } = await ctx();
      const st = await grace.settings.read();
      if (!st.pending) throw new Error("no pending proposal");
      await waitUntil(provider, st.pending.applyAfter + 1000);
      console.log(`applied in ${await send(await grace.settings.apply(), provider, await wallet.getChangeAddress())}`);
      return;
    }
    case "send": {
      const target = pos[1] as Role;
      const { grace, provider, wallet } = await ctx();
      const { wallet: tw } = await createWalletFromEnv(requireEnv(target));
      const to = await tw.getChangeAddress();
      const value: Record<string, bigint> = { lovelace: units(pos[2]) };
      if (pos[3]) value[grace.scripts.usdm.unit] = units(pos[3]);
      const built = await grace.builder.build([output({ address: to, value })], { payer: wallet });
      console.log(`sent in ${await send(built, provider, await wallet.getChangeAddress())} -> ${to}`);
      return;
    }
    case "usdm-mint": {
      const { grace, provider, wallet } = await ctx();
      console.log(`minted in ${await send(await grace.mintUsdm(units(pos[1])), provider, await wallet.getChangeAddress())}`);
      return;
    }
    case "oracle-init": {
      const env = requireEnv();
      const d = loadDeployment(env.network)!;
      const { wallet, provider } = await createWalletFromEnv(env);
      const network = await resolveNetwork(env, provider);
      const { Grace: G } = await import("./grace.js");
      const seed = (await provider.fetchAddressUTxOs(await wallet.getChangeAddress())).find(
        (u) => u.output.amount.length === 1 && BigInt(u.output.amount[0].quantity) > 5_000_000n,
      );
      if (!seed) throw new Error("need a pure-ADA UTxO > 5 ADA in the operator wallet");
      const { built, deployment } = await G.initOracle({
        provider, network, wallet, deployment: d, seedUtxo: seed, tokenName: (await import("./scripts.js")).ORACLE_NAME_HEX, priceMicroUsdmPerAda: units(pos[1]),
      });
      const txHash = await send(built, provider, await wallet.getChangeAddress());
      saveDeployment(deployment);
      const g = new G({ provider, network, wallet, deployment });
      console.log(`oracle ${txHash}\nmarket address ${g.scripts.market!.address}`);
      return;
    }
    case "oracle-set": {
      const { grace, provider, wallet } = await ctx();
      console.log(`price set in ${await send(await grace.setPrice(units(pos[1])), provider, await wallet.getChangeAddress())}`);
      return;
    }
    case "pool-init": {
      const { grace, provider, wallet } = await ctx();
      console.log(`pool seeded in ${await send(await grace.poolInit(units(pos[1])), provider, await wallet.getChangeAddress())}`);
      return;
    }
    case "borrow": {
      const { grace, provider, wallet } = await ctx();
      console.log(`loan opened in ${await send(await grace.borrow(units(pos[1]), units(pos[2])), provider, await wallet.getChangeAddress())}`);
      return;
    }
    case "loans": {
      const { grace } = await ctx();
      for (const l of await grace.listLoans())
        console.log(`${l.utxo.input.txHash}#${l.utxo.input.outputIndex}  collateral ${fmt(l.datum.collateralLovelace)} ADA  debt ${fmt(l.datum.debtUsdm)} USDM  value ${fmt(l.collateralValueUsdm)}  ${l.unhealthy ? "UNHEALTHY" : "healthy"}`);
      return;
    }
    case "repay": {
      const { grace, provider, wallet } = await ctx();
      const loan = parseRef(pos[1], (await grace.listLoans()).map((l) => l.utxo));
      console.log(`repaid in ${await send(await grace.repay(loan), provider, await wallet.getChangeAddress())}`);
      return;
    }
    case "liquidate": {
      const { grace, provider, wallet } = await ctx();
      const loan = parseRef(pos[1], (await grace.listLoans()).map((l) => l.utxo));
      const { built, vault } = await grace.liquidate(loan);
      console.log(`liquidated in ${await send(built, provider, await wallet.getChangeAddress())}; vault expires ${new Date(vault.expiresAt).toISOString()}`);
      return;
    }
    case "vaults": {
      const { grace } = await ctx();
      for (const v of await grace.listVaults())
        console.log(
          `${v.utxo.input.txHash}#${v.utxo.input.outputIndex}  ${v.datum.kind}  locked ${fmt(v.datum.lockedQty)}  strike ${fmt(v.datum.strikeQty)} + fee ${fmt(v.datum.feeQty)}  ${v.state === "open" ? `${Math.round(v.msLeft / 1000)}s left` : "EXPIRED"}  holder ${v.datum.rightHolder.hash.slice(0, 8)}  taker ${v.datum.taker.slice(0, 16)}…`,
        );
      return;
    }
    case "exercise": {
      const { grace, provider, wallet } = await ctx();
      const v = parseRef(pos[1], (await grace.listVaults()).map((x) => x.utxo));
      console.log(`bought back in ${await send(await grace.exercise(v), provider, await wallet.getChangeAddress())}`);
      return;
    }
    case "claim": {
      const { grace, provider, wallet } = await ctx();
      const v = parseRef(pos[1], (await grace.listVaults()).map((x) => x.utxo));
      const vd = (await grace.listVaults()).find((x) => x.utxo === v)!.datum;
      await waitUntil(provider, vd.expiresAt + 2000);
      console.log(`claimed in ${await send(await grace.claim(v), provider, await wallet.getChangeAddress())}`);
      return;
    }
    case "extend": {
      const { grace, provider, wallet } = await ctx();
      const v = parseRef(pos[1], (await grace.listVaults()).map((x) => x.utxo));
      console.log(`extended in ${await send(await grace.extend(v, Number(pos[2])), provider, await wallet.getChangeAddress())}`);
      return;
    }
    case "regret-sell": {
      const { grace, provider, wallet } = await ctx();
      const { wallet: mm } = await createWalletFromEnv(requireEnv("marketmaker"));
      const { built, vault } = await regretSell(grace, mm, { qtyLovelace: units(pos[1]), priceUsdm: units(pos[2]), premiumUsdm: units(pos[3]), windowMs: Number(pos[4]) });
      await signBoth(built, wallet as never, mm as never);
      await waitForTx(provider, built.txHash, await wallet.getChangeAddress());
      console.log(`sold with undo right in ${built.txHash}; buy back until ${new Date(vault.expiresAt).toISOString()}`);
      return;
    }
    case "keeper": {
      const { grace, provider, wallet } = await ctx();
      const addr = await wallet.getChangeAddress();
      await runKeeper(grace, (b) => send(b, provider, addr), Number(pos[1] ?? 10_000));
      return;
    }
    default:
      throw new Error(`unknown command "${cmd}"`);
  }
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error(`error: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);

