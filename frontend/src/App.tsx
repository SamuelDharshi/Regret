import { BlockfrostProvider, BrowserWallet, KoiosProvider, type UTxO } from "@meshsdk/core";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  type BuiltTxLike,
  chainTime,
  type Deployment,
  Grace,
  type GraceParams,
  type LoanView,
  valueInQuote,
  type VaultView,
} from "./lib";

// Screens (PRD §8.4): Dashboard · My Loans · Grace Vaults (owner / taker) · Protocol.
// "Undo a sale" (RFQ) is the P1 flow, driven from the CLI: `regret-sell`.

const env = import.meta.env;
const NETWORK = (env.VITE_CARDANO_NETWORK ?? "preprod") as "preprod" | "preview";
const demo = new URLSearchParams(location.search).get("demo") === "1";
const U = 1_000_000n;
const fmt = (n: bigint, d = 2) => (Number(n) / 1e6).toFixed(d);

/** Map script/validity failures to human text (PRD §8.5). */
function humanError(e: unknown): string {
  const m = String((e as Error)?.message ?? e);
  if (/expired/i.test(m) || /ValidityInterval|OutsideValidity/i.test(m)) return "Window expired - the grace period is over.";
  if (/stale|oracle/i.test(m)) return "Price feed stale - the oracle needs an update.";
  if (/paused/i.test(m)) return "Protocol is paused: buybacks are disabled (claims still work).";
  if (/insufficient|InsufficientFunds|UTxO Balance/i.test(m)) return "Insufficient funds (need the strike + fee in USDM and a little ADA for fees).";
  if (/User declined|declined|cancel/i.test(m)) return "Signature declined.";
  return m;
}

function makeProvider() {
  if (env.VITE_PROVIDER === "koios") return new KoiosProvider(NETWORK, env.VITE_KOIOS_TOKEN || "");
  if (!env.VITE_BLOCKFROST_PROJECT_ID) throw new Error("Set VITE_BLOCKFROST_PROJECT_ID (or VITE_PROVIDER=koios) in frontend/.env");
  return new BlockfrostProvider(env.VITE_BLOCKFROST_PROJECT_ID);
}

export function App() {
  const [wallets, setWallets] = useState<{ id: string; name: string }[]>([]);
  const [grace, setGrace] = useState<Grace | null>(null);
  const [tab, setTab] = useState<"dash" | "loans" | "owner" | "taker" | "protocol">("dash");
  const [err, setErr] = useState<string>("");
  const [note, setNote] = useState<string>("");
  const [busy, setBusy] = useState(false);
  const [data, setData] = useState<{ price?: { num: bigint; den: bigint; at: number }; loans: LoanView[]; vaults: VaultView[]; now: number; me: string; params?: GraceParams; pending?: unknown }>({ loans: [], vaults: [], now: 0, me: "" });

  const [ada, setAda] = useState("1000"); const [debt, setDebt] = useState("300");
  const [newPrice, setNewPrice] = useState("0.30");

  useEffect(() => { void BrowserWallet.getAvailableWallets().then(setWallets); }, []);

  const connect = async (id: string) => {
    try {
      setErr("");
      const wallet = await BrowserWallet.enable(id);
      const dep: Deployment = await (await fetch(env.VITE_DEPLOYMENT_JSON ?? "/deployment.preprod.json")).json();
      const provider = makeProvider();
      setGrace(new Grace({ provider, network: NETWORK, wallet, deployment: dep }));
    } catch (e) { setErr(humanError(e)); }
  };

  const refresh = useCallback(async () => {
    if (!grace) return;
    try {
      const [{ datum }, loans, vaults, now, me, st] = await Promise.all([grace.readOracle(), grace.listLoans(), grace.listVaults(), chainTime(grace.provider), grace.address(), grace.settings.read()]);
      setData({ price: { num: datum.priceNum, den: datum.priceDen, at: datum.updatedAt }, loans, vaults, now, me, params: st.params, pending: st.pending });
    } catch (e) { setErr(humanError(e)); }
  }, [grace]);

  useEffect(() => { void refresh(); const t = setInterval(() => void refresh(), 15_000); return () => clearInterval(t); }, [refresh]);

  const run = async (label: string, build: () => Promise<BuiltTxLike>) => {
    setBusy(true); setErr(""); setNote("");
    try {
      const built = await build();
      await built.sign();
      await built.submit();
      setNote(`${label}: submitted ${built.txHash}`);
      setTimeout(() => void refresh(), 20_000);
    } catch (e) { setErr(humanError(e)); } finally { setBusy(false); }
  };

  const myHash = useMemo(() => (data.me ? data.me : ""), [data.me]);
  const price = data.price;
  const mine = (v: VaultView) => v.datum.rightPayout === myHash;
  const taking = (v: VaultView) => v.datum.taker === myHash;

  if (!grace) {
    return (
      <main>
        <h1>Regret</h1>
        <p className="sub">After a liquidation or a panic sale, buy your asset back at the price it was taken at.</p>
        {err && <div className="err">{err}</div>}
        <div className="card"><div className="muted">Connect a CIP-30 wallet on {NETWORK}</div>
          {wallets.length === 0 && <p className="warn">No wallet found (Eternl / Lace / Vespr).</p>}
          {wallets.map((w) => <button key={w.id} style={{ marginRight: 8, marginTop: 8 }} onClick={() => void connect(w.id)}>{w.name}</button>)}
        </div>
      </main>
    );
  }

  const countdown = (ms: number) => { const s = Math.max(0, Math.floor(ms / 1000)); return `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`; };

  const vaultCard = (v: VaultView, as: "owner" | "taker") => {
    const d = v.datum;
    const total = d.strikeQty + d.feeQty;
    const worth = price ? valueInQuote(d.lockedQty, price.num, price.den) : 0n;
    const delta = worth - total;
    const left = d.expiresAt - data.now;
    return (
      <div className="card" key={`${v.utxo.input.txHash}#${v.utxo.input.outputIndex}`}>
        <div className="row"><b>{fmt(d.lockedQty)} ADA locked</b><span className={left > 0 ? "warn" : "bad"}>{left > 0 ? `${countdown(left)} left` : "window expired"}</span></div>
        <div className="muted">Strike {fmt(d.strikeQty)} + buyback fee {fmt(d.feeQty)} + protocol fee {fmt(d.protocolFeeQty)} USDM · you receive {fmt(d.lockedQty)} ADA</div>
        {as === "owner" && left > 0 && price && (
          <div className={`banner ${delta < 0n ? "err" : ""}`}>Buy back now: {delta >= 0n ? "+" : "-"}${fmt(delta < 0n ? -delta : delta)} vs walking away (ADA now worth ${fmt(worth)}; you pay ${fmt(total + d.protocolFeeQty)})</div>
        )}
        <div className="row" style={{ marginTop: 8 }}>
          <span className="muted">{d.kind} · <code>{v.utxo.input.txHash.slice(0, 12)}…#{v.utxo.input.outputIndex}</code></span>
          {as === "owner" && <button disabled={busy || left <= 0 || !!data.params?.pauseProtocol} onClick={() => void run("Buy back", () => grace.exercise(v.utxo as UTxO))}>Buy back</button>}
          {as === "taker" && <button className="alt" disabled={busy || left > 0} onClick={() => void run("Claim", () => grace.claim(v.utxo as UTxO))}>Claim</button>}
        </div>
      </div>
    );
  };

  return (
    <main>
      <h1>Regret</h1>
      <p className="sub">Network {NETWORK} · wallet <code>{data.me.slice(0, 24)}…</code></p>
      {err && <div className="err">{err}</div>}
      {note && <div className="banner">{note}</div>}
      <nav>{(["dash", "loans", "owner", "taker", "protocol"] as const).map((t) => <button key={t} className={tab === t ? "on" : ""} onClick={() => setTab(t)}>{{ dash: "Dashboard", loans: "My Loans", owner: "Grace Vaults (owner)", taker: "Grace Vaults (taker)", protocol: "Protocol" }[t]}</button>)}</nav>

      {tab === "dash" && (<>
        <h2>Oracle price</h2>
        <div className="card"><b>1 ADA = {price ? (Number(price.num) / Number(price.den)).toFixed(4) : "…"} USDM</b><div className="muted">updated {price ? new Date(price.at).toLocaleString() : "…"} (self-operated feed)</div>
          {demo && <div style={{ marginTop: 8 }}>
            <input value={newPrice} onChange={(e) => setNewPrice(e.target.value)} /> <button disabled={busy} onClick={() => void run("Set price", () => grace.setPrice(BigInt(Math.round(Number(newPrice) * 1e6))))}>Set price</button>{" "}
            <button className="danger" disabled={busy} onClick={() => void run("Crash price", () => grace.setPrice(300_000n))}>Crash price</button>{" "}
            <button className="alt" disabled={busy} onClick={() => void run("Recover price", () => grace.setPrice(480_000n))}>Recover price</button>
            <div className="muted">Operator wallet only.</div></div>}
        </div>
        <h2>Loans</h2>
        {data.loans.map((l) => loanCard(l))}
        {data.loans.length === 0 && <p className="muted">No open loans.</p>}
      </>)}

      {tab === "loans" && (<>
        <h2>Borrow</h2>
        <div className="card"><div className="row"><span>Collateral (ADA) <input value={ada} onChange={(e) => setAda(e.target.value)} /> Borrow (USDM) <input value={debt} onChange={(e) => setDebt(e.target.value)} /></span>
          <button disabled={busy} onClick={() => void run("Borrow", () => grace.borrow(BigInt(Math.round(Number(ada) * 1e6)), BigInt(Math.round(Number(debt) * 1e6))))}>Open loan</button></div>
          <div className="muted">Liquidation at {grace.deployment.liqThresholdBps / 100}% of collateral value. If liquidated, you get a {Math.round(grace.deployment.windowMs / 60000)} min window to buy back.</div></div>
        <h2>My loans</h2>
        {data.loans.filter((l) => l.datum.ownerAddr === myHash).map((l) => loanCard(l, true))}
      </>)}

      {tab === "owner" && (<><h2>Grace Vaults - you can buy back</h2>{data.vaults.filter(mine).map((v) => vaultCard(v, "owner"))}{data.vaults.filter(mine).length === 0 && <p className="muted">None. You have no liquidated or sold positions in a grace window.</p>}</>)}
      {tab === "taker" && (<><h2>Grace Vaults - you are the taker</h2>{data.vaults.filter(taking).map((v) => vaultCard(v, "taker"))}{data.vaults.filter(taking).length === 0 && <p className="muted">None.</p>}</>)}

      {tab === "protocol" && (<><h2>Settings (ContractsLibrary)</h2>
        <div className="card"><pre style={{ margin: 0, whiteSpace: "pre-wrap" }}>{JSON.stringify(data.params, (_, x) => (typeof x === "bigint" ? x.toString() : x), 2)}</pre></div>
        <h2>Pending proposal</h2><div className="card"><pre style={{ margin: 0 }}>{data.pending ? JSON.stringify(data.pending, (_, x) => (typeof x === "bigint" ? x.toString() : x), 2) : "none - changes take a propose, wait, apply cycle."}</pre></div>
        <h2>Deployed scripts</h2><div className="card"><div className="muted">vault</div><code>{grace.scripts.vault.address}</code><div className="muted">market</div><code>{grace.scripts.market?.address}</code><div className="muted">oracle</div><code>{grace.scripts.oracle?.address}</code></div></>)}
    </main>
  );

  function loanCard(l: LoanView, actions = false) {
    const health = l.collateralValueUsdm > 0n ? Number((l.datum.debtUsdm * 10_000n) / l.collateralValueUsdm) / 100 : 999;
    const thr = grace!.deployment.liqThresholdBps / 100;
    return (
      <div className="card" key={`${l.utxo.input.txHash}#${l.utxo.input.outputIndex}`}>
        <div className="row"><b>{fmt(l.datum.collateralLovelace)} ADA / {fmt(l.datum.debtUsdm)} USDM</b><span className={l.unhealthy ? "bad" : "good"}>{l.unhealthy ? "LIQUIDATABLE" : "healthy"}</span></div>
        <div className="muted">LTV {health.toFixed(1)}% (liquidated above {thr}%) · collateral worth ${fmt(l.collateralValueUsdm)}</div>
        <div className="bar"><i style={{ width: `${Math.min(100, (health / thr) * 100)}%`, background: l.unhealthy ? "#ef4444" : "#22c55e" }} /></div>
        {actions && <div style={{ marginTop: 8 }}><button className="alt" disabled={busy} onClick={() => void run("Repay", () => grace!.repay(l.utxo as UTxO))}>Repay</button></div>}
        {!actions && l.unhealthy && <div style={{ marginTop: 8 }}><button className="danger" disabled={busy} onClick={() => void run("Liquidate", async () => (await grace!.liquidate(l.utxo as UTxO)).built)}>Liquidate</button></div>}
      </div>
    );
  }
}
