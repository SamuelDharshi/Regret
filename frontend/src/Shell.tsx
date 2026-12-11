import { useEffect, useState, type ReactNode } from "react";

export const explorerTx = (network: string, hash: string) =>
  `https://${network === "mainnet" ? "" : `${network}.`}cardanoscan.io/transaction/${hash}`;

export function TxLink({ network, hash }: { network: string; hash: string }) {
  return <a href={explorerTx(network, hash)} target="_blank" rel="noreferrer"><code>{hash.slice(0, 10)}…{hash.slice(-6)}</code></a>;
}

/** Transparent at the top of the page; sticky blurred panel once scrolled. */
export function Navbar({ children }: { children?: ReactNode }) {
  const [scrolled, setScrolled] = useState(false);
  useEffect(() => {
    const on = () => setScrolled(window.scrollY > 40);
    on(); window.addEventListener("scroll", on, { passive: true });
    return () => window.removeEventListener("scroll", on);
  }, []);
  return (
    <header className={`nav${scrolled ? " scrolled" : ""}`}>
      <a className="brand" href="/"><img src="/logo.svg" alt="" />Regret</a>
      <nav className="links">{children}</nav>
    </header>
  );
}

export function Footer() {
  return <footer className="footer"><span>Regret</span></footer>;
}

const icon = {
  lock: <svg viewBox="0 0 24 24"><rect x="5" y="11" width="14" height="9" rx="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3" /></svg>,
  undo: <svg viewBox="0 0 24 24"><path d="M9 14 4 9l5-5" /><path d="M4 9h10a6 6 0 0 1 0 12h-3" /></svg>,
  clock: <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></svg>,
};

export function Landing({ error, wallets, onConnect, network }: { error: string; wallets: { id: string; name: string }[]; onConnect: (id: string) => void; network: string }) {
  return (
    <>
      <Navbar><a href="#how">How it works</a></Navbar>
      <section className="hero">
        <h1>Sold too early? <em>Undo it.</em></h1>
        <p>Buy back what you sold or lost to liquidation, at the same price, within a set time.</p>
        {error && <div className="err">{error}</div>}
        <div className="wallets">
          {wallets.map((w) => <button key={w.id} onClick={() => onConnect(w.id)}>Connect {w.name}</button>)}
          {wallets.length === 0 && <span className="muted">Install a Cardano wallet (Eternl, Lace or Vespr) to continue.</span>}
        </div>
        <p className="muted" style={{ marginTop: 16 }}>Cardano {network}</p>
      </section>
      <section className="cards" id="how">
        <div className="feature">{icon.lock}<h3>Lock</h3><p>Your asset goes into a vault when you sell or get liquidated.</p></div>
        <div className="feature">{icon.clock}<h3>Wait</h3><p>You get a short window to change your mind.</p></div>
        <div className="feature">{icon.undo}<h3>Buy back</h3><p>Pay the same price plus a small fee and it is yours again.</p></div>
      </section>
      <Footer />
    </>
  );
}
