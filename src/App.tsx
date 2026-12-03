import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { ArrowRight, Copy, Check, ExternalLink, Flame, Repeat, Coins, Landmark } from "lucide-react";
import cfg from "../config/treasury.json";
import { FundingBanner, SpreadBanner, DeltaTile, EquitiesArt, CommoditiesArt, FxArt } from "./art.js";
import type { Treasury, WalletView, Claims } from "../api/_treasury.js";
const Docs = lazy(() => import("./Docs.js"));

type Opp = {
  market: string; assetClass: string; hlFundingApr: number; lighterFundingApr: number; fundingGapApr: number;
  shortVenue: string; longVenue: string; priceGapBps: number; richVenue: string; liquidityUsd: number;
};
type Feed = { updatedAt: number; summary: { markets: number; classes: Record<string, number>; topFiveGapApr: number }; opportunities: Opp[] };

const MINT = cfg.token.mint;
const SYMBOL = cfg.token.symbol;
const BUY_URL = MINT ? `https://jup.ag/swap/SOL-${MINT}` : "";
const usd = (n: number) => {
  const a = Math.abs(n), s = n < 0 ? "−" : "";
  return a >= 1e6 ? `${s}$${(a / 1e6).toFixed(2)}M` : a >= 1e3 ? `${s}$${(a / 1e3).toFixed(1)}K` : `${s}$${a.toFixed(2)}`;
};
const amt = (n: number, d = 2) => n.toLocaleString("en-US", { maximumFractionDigits: d });
const short = (a: string) => (a.length > 14 ? `${a.slice(0, 5)}…${a.slice(-4)}` : a);
const ago = (t: number) => {
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)}m ago` : `${Math.round(s / 3600)}h ago`;
};
const VENUE: Record<string, string> = { solana: "Solana", hyperliquid: "Hyperliquid", lighter: "Lighter", drift: "Drift", aster: "Aster" };
const placeholder = (w: (typeof cfg.wallets)[number]): WalletView => ({ ...(w as WalletView), status: (w as { planned?: boolean }).planned ? "planned" : "not-set-up", valueUsd: 0 });

/** The Equinox wordmark: the O is a day/night disc. */
export function Wordmark({ light = false }: { light?: boolean }) {
  return (
    <span className={`wordmark ${light ? "light" : ""}`}>
      EQUIN
      <svg viewBox="0 0 20 20" width="15" height="15" aria-hidden="true">
        <circle cx="10" cy="10" r="8" fill="none" stroke="currentColor" strokeWidth="1.6" />
        <path d="M10 2 A8 8 0 0 1 10 18 Z" fill="currentColor" />
      </svg>
      X
    </span>
  );
}

function usePoll<T>(url: string, ms: number) {
  const [data, setData] = useState<T | null>(null);
  const [err, setErr] = useState("");
  useEffect(() => {
    let alive = true;
    const load = () =>
      fetch(url)
        .then((r) => r.json())
        .then((j) => alive && (j.error ? setErr(j.error) : (setData(j), setErr(""))))
        .catch(() => alive && setErr("Live data is unavailable right now."));
    load();
    const t = setInterval(load, ms);
    return () => { alive = false; clearInterval(t); };
  }, [url, ms]);
  return { data, err };
}

const X_URL = cfg.token.x;
const NAV: [string, string][] = [["How it works", "#how"], ["Wallets", "#wallets"], ["Live spreads", "#live"], ["Docs", "#/docs"]];
const XMark = () => <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" /></svg>;

/** Wordmark, page links, X and the buy button. `light` on the dark hero, dark on the light docs page. */
function TopNav({ light }: { light: boolean }) {
  return (
    <header className={`hero-top ${light ? "" : "plain"}`}>
      <a href="#/" aria-label="Equinox home"><Wordmark light={light} /></a>
      <nav className="topnav" aria-label="Sections">{NAV.map(([l, h]) => <a key={h} href={h}>{l}</a>)}</nav>
      <div className="top-right">
        {X_URL && <a className={`xbtn ${light ? "" : "dark"}`} href={X_URL} target="_blank" rel="noreferrer" aria-label="Equinox on X"><XMark /></a>}
        {BUY_URL ? <a className={`btn ${light ? "white" : "dark"}`} href={`https://pump.fun/coin/${MINT}`} target="_blank" rel="noreferrer">BUY ${SYMBOL}</a> : <span className={`btn ${light ? "white" : "dark"}`} aria-disabled="true">${SYMBOL} · SOON</span>}
      </div>
    </header>
  );
}

/** "#/docs?s=…" is the docs page; anything else is the home page, where a plain "#id" scrolls to that section. */
function useRoute() {
  const read = () => {
    const h = location.hash;
    if (h.startsWith("#/docs")) return { page: "docs" as const, section: new URLSearchParams(h.split("?")[1] ?? "").get("s"), anchor: null };
    return { page: "home" as const, section: null, anchor: h && !h.startsWith("#/") ? h.slice(1) : null };
  };
  const [r, set] = useState(read);
  useEffect(() => { const on = () => set(read()); addEventListener("hashchange", on); return () => removeEventListener("hashchange", on); }, []);
  useEffect(() => {
    if (r.page !== "home") return;
    if (r.anchor) requestAnimationFrame(() => document.getElementById(r.anchor!)?.scrollIntoView({ behavior: "smooth" }));
    else if (location.hash === "#/") window.scrollTo(0, 0);
  }, [r.page, r.anchor]);
  return r;
}

function Pill({ children }: { children: React.ReactNode }) {
  return <span className="pill">{children}</span>;
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false);
  return (
    <button className="copy" aria-label={`Copy ${label}`} onClick={() => navigator.clipboard?.writeText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 1500); })}>
      {done ? <Check size={13} /> : <Copy size={13} />}
    </button>
  );
}

function CaBar() {
  return (
    <div className="ca-bar">
      <span className="caps">CA</span>
      {MINT ? (
        <>
          <code>{MINT}</code>
          <CopyButton text={MINT} label="contract address" />
        </>
      ) : (
        <code className="muted">{`$${SYMBOL} launches on Solana soon`}</code>
      )}
    </div>
  );
}

function Board({ feed, err, limit }: { feed: Feed | null; err: string; limit?: number }) {
  const [all, setAll] = useState(false);
  const rows = useMemo(() => {
    const list = feed?.opportunities ?? [];
    const filtered = all ? list : list.filter((o) => o.liquidityUsd >= 250_000);
    return limit ? filtered.slice(0, limit) : filtered;
  }, [feed, all, limit]);
  return (
    <div className="board">
      <div className="board-head">
        <span className="dot" /> Live from Hyperliquid and Lighter
        <label className="toggle">
          <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> Include thin markets
        </label>
      </div>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Market</th><th>Class</th><th className="num">Funding gap / yr</th><th>Short on</th><th>Long on</th><th className="num">Price gap</th><th className="num">Depth</th>
            </tr>
          </thead>
          <tbody>
            {!feed && (
              <tr><td colSpan={7} className="muted">{err || "Reading funding rates…"}</td></tr>
            )}
            {rows.map((o) => (
              <tr key={o.market}>
                <td><b>{o.market}</b></td>
                <td className="muted">{o.assetClass}</td>
                <td className="num gap">{o.fundingGapApr.toFixed(1)}%</td>
                <td><span className="venue">{o.shortVenue}</span></td>
                <td><span className="venue">{o.longVenue}</span></td>
                <td className="num">{o.priceGapBps.toFixed(1)} bp</td>
                <td className="num muted">{usd(o.liquidityUsd)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {feed && <p className="fine">Gross gaps before trading costs. Depth is the smaller of the two venues' open interest.</p>}
    </div>
  );
}

function statusChip(w: WalletView) {
  if (w.status === "live") return <span className="chip live"><i /> LIVE</span>;
  if (w.status === "planned") return <span className="chip planned">COMING</span>;
  if (w.status === "error") return <span className="chip error" title={w.error}>CAN'T READ</span>;
  return <span className="chip setting">SETTING UP</span>;
}

function WalletCard({ w }: { w: WalletView }) {
  const isDesk = w.role === "strategy";
  const Icon = w.role === "fees" ? Coins : w.role === "buyback" ? Flame : Landmark;
  const pnl = (w.equityUsd ?? 0) - (w.depositedUsd ?? 0);
  return (
    <article className={`wcard ${w.status}`}>
      <header>
        <span className="wicon"><Icon size={16} /></span>
        <div className="wtitle">
          <b>{w.label}</b>
          <span className="muted">{VENUE[w.chain] ?? w.chain}{isDesk ? " desk" : ""}</span>
        </div>
        {statusChip(w)}
      </header>
      {w.status === "live" ? (
        isDesk ? (
          <>
            <div className="wbig">{usd(w.equityUsd ?? 0)}<small>equity</small></div>
            <dl className="wkv">
              <div><dt>Funded with</dt><dd>{w.depositedUsd ? usd(w.depositedUsd) : "—"}</dd></div>
              <div><dt>P&amp;L</dt><dd className={pnl >= 0 ? "up" : "down"}>{w.depositedUsd ? usd(pnl) : "—"}</dd></div>
              <div><dt>Funding, 12 mo</dt><dd>{w.chain === "hyperliquid" ? usd(w.fundingUsd ?? 0) : "in P&L"}</dd></div>
              <div><dt>Open legs</dt><dd>{w.positions?.length ?? 0}</dd></div>
            </dl>
            {!!w.positions?.length && (
              <ul className="legs">
                {w.positions.slice(0, 6).map((p) => (
                  <li key={p.market + p.side}><span className={`side ${p.side}`}>{p.side.toUpperCase()}</span> {p.market.replace(/^xyz:/, "")} <span className="muted">{usd(p.sizeUsd)}</span></li>
                ))}
              </ul>
            )}
          </>
        ) : (
          <>
            <div className="wbig">{amt(w.sol ?? 0, 3)}<small>SOL</small></div>
            <dl className="wkv">
              <div><dt>Value</dt><dd>{usd(w.valueUsd)}</dd></div>
              <div><dt>USDC</dt><dd>{amt(w.usdc ?? 0)}</dd></div>
              {MINT && <div><dt>${SYMBOL}</dt><dd>{amt(w.tokens ?? 0, 0)}</dd></div>}
            </dl>
          </>
        )
      ) : (
        <p className="wempty">{w.status === "error" ? `Address set, but it can't be read right now: ${w.error}` : w.note}</p>
      )}
      <footer>
        {w.address ? (
          <>
            <code>{short(w.address)}</code>
            <CopyButton text={w.address} label={`${w.label} address`} />
            {w.explorer && <a className="ext" href={w.explorer} target="_blank" rel="noreferrer" aria-label={`${w.label} on an explorer`}><ExternalLink size={13} /></a>}
          </>
        ) : (
          <code className="muted">Address added when it's set up</code>
        )}
      </footer>
    </article>
  );
}

function Home({ feed, ferr, t, terr, cl }: { feed: Feed | null; ferr: string; t: Treasury | null; terr: string; cl: Claims | null }) {
  const split = cfg.profitSplit;
  const all = t ? t.wallets : cfg.wallets.map(placeholder);
  const desks = all.filter((w) => w.role === "strategy");
  const treasuryWallets = all.filter((w) => w.role !== "strategy");
  const c = feed?.summary.classes;
  return (
    <>
      <section className="hero-wrap">
        <div className="hero">
          <div className="columns" aria-hidden="true">
            {[62, 48, 74, 40, 58, 82, 36, 66, 50, 78, 44, 70, 56, 64].map((h, i) => <i key={i} style={{ height: `${h}%` }} />)}
          </div>
          <TopNav light />
          <div className="hero-body">
            <div className="hero-copy">
              <div className="products">
                <span className="product on"><Wordmark light /> <em>|</em> <b>${SYMBOL}</b> × <small>PUMP.FUN · SOLANA</small></span>
                <span className="product"><b>DESK</b> × <small>HYPERLIQUID · LIGHTER</small></span>
              </div>
              <h1>Every trade funds<br />a market-neutral desk</h1>
              <p className="lede">${SYMBOL} launches on pump.fun. The creator fee from every trade goes to a funding-arbitrage desk on Hyperliquid and Lighter. Its profit buys back and burns ${SYMBOL}, and the rest compounds.</p>
              <div className="hero-ctas">
                <a className="btn white arrow" href="#wallets">SEE THE WALLETS <span className="circle"><ArrowRight size={14} /></span></a>
                <a className="btn glass" href="#/docs">HOW IT WORKS</a>
              </div>
              <CaBar />
            </div>
            <div className="stat-cards">
              <div className="stat a">
                <span className="big">{cl ? amt(cl.sol, 2) : "0"}<small> SOL</small></span>
                <span className="label">FEES CLAIMED{cl ? ` · ${usd(cl.usd)}` : ""}</span>
              </div>
              <div className="stat b">
                <span className="big">{t?.token.burnedPct != null ? `${t.token.burnedPct.toFixed(2)}%` : "0%"}</span>
                <span className="label">OF SUPPLY BURNED</span>
              </div>
            </div>
          </div>
        </div>
      </section>

      <section className="sec">
        <div className="tstats" aria-live="polite">
          {[
            ["Total fees claimed", cl ? `${amt(cl.sol, 3)} SOL` : "…", cl ? (cl.tracking ? `${usd(cl.usd)}${cl.complete ? "" : " · recent history"}` : "starts when the fee wallet is set") : "reading the fee wallet"],
            ["Desk equity", t ? usd(t.desks.equityUsd) : "—", t ? `${t.desks.live} of ${desks.length} desks live` : ""],
            ["Desk P&L", t && t.desks.depositedUsd ? usd(t.desks.pnlUsd) : "—", t ? `on ${usd(t.desks.depositedUsd)} funded` : ""],
            ["Funding collected", t ? usd(t.desks.fundingUsd) : "—", "last 12 months, Hyperliquid"],
            [`$${SYMBOL} burned`, t?.token.burned != null ? amt(t.token.burned, 0) : "—", t?.token.burnedPct != null ? `${t.token.burnedPct.toFixed(3)}% of supply` : "starts with the first buyback"],
            ["Profit split", `${split.buybackBurnPct} / ${split.compoundPct}`, "burn / compound"],
          ].map(([k, v, s]) => (
            <div key={k}><span className="caps left">{k}</span><b>{v}</b><small className="muted">{s}</small></div>
          ))}
        </div>
        {terr && <p className="fine center-text">{terr}</p>}
        {t && <p className="fine center-text">Read live from Solana, Hyperliquid and Lighter · updated {ago(t.updatedAt)}</p>}
      </section>

      <section className="sec center" id="how">
        <Pill>WHERE THE MONEY GOES</Pill>
        <h2 className="fade">From every trade to every burn</h2>
        <div className="flowline">
          {[
            [<Coins key="a" size={18} />, "Creator fee", `pump.fun pays $${SYMBOL}'s creator fee on every buy and sell, in SOL.`],
            [<Landmark key="b" size={18} />, "Fee wallet", "Fees are claimed and sent on: SOL to Hyperliquid, USDC to Lighter, both straight from Solana."],
            [<Repeat key="c" size={18} />, "Funding-arb desks", "Short where funding pays more, long where it pays less. Same size, no price bet."],
            [<Flame key="d" size={18} />, `${split.buybackBurnPct}% buyback & burn`, `Profit buys $${SYMBOL} on the open market and burns it.`],
            [<ArrowRight key="e" size={18} />, `${split.compoundPct}% compounds`, "The rest stays on the desks, so they trade bigger next time."],
          ].map(([icon, h, p], i) => (
            <div className="fstep" key={i}>
              <span className="fnum">{icon}</span>
              <b>{h}</b>
              <p className="muted">{p}</p>
            </div>
          ))}
        </div>
        <a className="text-link" href="#/docs?s=flow">Read the full walkthrough →</a>
      </section>

      <section className="sec" id="wallets">
        <div className="split-head">
          <div>
            <Pill>THE WALLETS</Pill>
            <h2 className="fade">Every wallet,<br />balance on show</h2>
          </div>
          <div className="right-col">
            <p className="muted">These are all of Equinox's wallets. Each balance is read live, and a wallet shows its address as soon as it's set up.</p>
            <span className="live-pill"><i /> LIVE <em>|</em> UPDATES {t ? ago(t.updatedAt).toUpperCase() : "…"}</span>
          </div>
        </div>
        <h3 className="wgroup">Treasury on Solana</h3>
        <div className="wgrid">{treasuryWallets.map((w) => <WalletCard key={w.id} w={w} />)}</div>
        <h3 className="wgroup">Trading desks</h3>
        <div className="wgrid">{desks.map((w) => <WalletCard key={w.id} w={w} />)}</div>
      </section>

      <section className="sec" id="engines">
        <div className="split-head">
          <div>
            <Pill>INSIDE THE DESK</Pill>
            <h2 className="fade">Two engines,<br />one neutral book</h2>
          </div>
          <div className="right-col">
            <p className="muted">The desk holds the same market on two venues, one side each, so price moves cancel and the gaps pay.</p>
            <span className="live-pill"><i /> LIVE <em>|</em> UPDATES {feed ? ago(feed.updatedAt).toUpperCase() : "…"}</span>
          </div>
        </div>
        <div className="engine-grid">
          <div className="engine-card">
            {[
              ["ENGINE 01", "Funding arbitrage", <FundingBanner key="1" />, "SHORT THE VENUE THAT PAYS MORE FUNDING, LONG THE OTHER, COLLECT THE GAP HOURLY"],
              ["ENGINE 02", "Cross-venue spread", <SpreadBanner key="2" />, "SAME MARKET, TWO VENUES: SELL THE RICH ONE, BUY THE CHEAP ONE, CLOSE WHEN THEY MEET"],
            ].map(([k, h, art, cap]) => (
              <div className="engine" key={k as string}>
                <Pill>{k}</Pill>
                <h3>{h}</h3>
                {art}
                <p className="caps left">{cap}</p>
              </div>
            ))}
          </div>
          <div className="flow" aria-hidden="true">
            <svg viewBox="0 0 120 600" preserveAspectRatio="none"><path d="M0 150 H40 Q60 150 60 170 V280 M0 450 H40 Q60 450 60 430 V320 M60 300 H120" fill="none" stroke="var(--line-strong)" strokeWidth="1.5" /></svg>
          </div>
          <div className="center-col">
            <span className="pill outline">PRICE RISK CANCELS</span>
            <DeltaTile />
            <b className="delta-label">Delta neutral</b>
          </div>
          <div className="net-card">
            <span className="pill glass">TODAY'S BEST GAPS</span>
            <p>Average of the top 5 liquid pairs, a year, before costs</p>
            <span className="net">+{feed ? feed.summary.topFiveGapApr.toFixed(2) : "—"}%</span>
          </div>
        </div>
        <div className="markets small">
          {[
            ["Equities", "Stock perps", <EquitiesArt key="e" />, c?.Equities],
            ["Commodities", "Metals, energy", <CommoditiesArt key="c" />, c?.Commodities],
            ["FX / Indexes", "Macro pairs, index perps", <FxArt key="f" />, c ? (c.FX ?? 0) + (c.Indexes ?? 0) : undefined],
          ].map(([name, sub, art, n]) => (
            <div className="market" key={name as string}>
              <div className="art-box">{art}</div>
              <h3>{name}</h3>
              <span className="muted">{sub}{n != null ? ` · ${n} live` : ""}</span>
            </div>
          ))}
        </div>
      </section>

      <section className="sec" id="live">
        <div className="split-head">
          <div>
            <Pill>LIVE SPREADS</Pill>
            <h2 className="fade">What the desk sees right now</h2>
          </div>
        </div>
        <Board feed={feed} err={ferr} limit={10} />
      </section>

      <section className="sec center">
        <Pill>VENUES</Pill>
        <h2 className="fade">Two desks live, two on the way</h2>
        <div className="venues four">
          {[
            ["HL", "Hyperliquid", "Desk A · HIP-3 stock, metal and FX perps", false],
            ["LT", "Lighter", "Desk B · zero-fee perp DEX", false],
            ["DR", "Drift", "Desk C · Solana perps, coming", true],
            ["AS", "Aster", "Desk D · more pairs, coming", true],
          ].map(([m, n, d, soon]) => (
            <div className={`venue-card ${soon ? "soon-card" : ""}`} key={n as string}>
              <span className="venue-mark">{m}</span>
              <div><b>{n}</b><span className="muted">{d}</span></div>
            </div>
          ))}
        </div>
      </section>

      <section className="proof" id="proof">
        <div className="proof-inner">
          <div className="proof-copy">
            <span className="pill">CHECK IT YOURSELF</span>
            <h2>Nothing hidden</h2>
            <p>Every wallet above is public. Claims land in the fee wallet, desk equity comes straight from Hyperliquid and Lighter, and every burn lowers ${SYMBOL}'s on-chain supply. The desks' keys can trade but can't withdraw. Moving profit to the burn wallet is a deliberate step, and you can see it here when it happens.</p>
            {BUY_URL ? (
              <a className="btn glass arrow" href={`https://solscan.io/token/${MINT}`} target="_blank" rel="noreferrer">${SYMBOL} ON SOLSCAN <span className="circle"><ArrowRight size={14} /></span></a>
            ) : (
              <span className="btn glass">${SYMBOL} · LAUNCHING ON SOLANA</span>
            )}
          </div>
          <div className="nav-card">
            <span className="caps left">THE RULES</span>
            <ul className="rules">
              <li><b>100%</b> of ${SYMBOL}'s creator fees fund the desks</li>
              <li><b>{split.buybackBurnPct}%</b> of profit buys back and burns ${SYMBOL}</li>
              <li><b>{split.compoundPct}%</b> of profit compounds on the desks</li>
              <li><b>0</b> price bets: every position is hedged on a second venue</li>
            </ul>
          </div>
        </div>
      </section>
    </>
  );
}

export default function App() {
  const route = useRoute();
  const { data: feed, err: ferr } = usePoll<Feed>("/api/opportunities", 60_000);
  const { data: t, err: terr } = usePoll<Treasury>("/api/treasury", 60_000);
  const { data: cl } = usePoll<Claims>("/api/claims", 300_000);
  return (
    <>
      <main>{route.page === "docs"
        ? <div className="docs-page"><TopNav light={false} /><Suspense fallback={<p className="fine center-text">Loading the docs…</p>}><Docs section={route.section} /></Suspense></div>
        : <Home feed={feed} ferr={ferr} t={t} terr={terr} cl={cl} />}</main>
      <footer className="foot">
        <div className="foot-left">
          <a href="#/"><Wordmark light /></a>
          <nav className="foot-nav" aria-label="Footer">{NAV.map(([l, h]) => <a key={h} href={h}>{l}</a>)}{X_URL && <a href={X_URL} target="_blank" rel="noreferrer">X ↗</a>}{MINT && <a href={`https://pump.fun/coin/${MINT}`} target="_blank" rel="noreferrer">pump.fun ↗</a>}{MINT && <a href={`https://dexscreener.com/solana/${MINT}`} target="_blank" rel="noreferrer">DexScreener ↗</a>}</nav>
        </div>
        <div className="foot-right">
          <span>${SYMBOL} is a memecoin, not an investment. Perps carry risk: venues can fail and gaps can close against the desk. Past fees and profit don't promise future ones.</span>
          <span>© 2026 EQUINOX</span>
        </div>
      </footer>
    </>
  );
}
