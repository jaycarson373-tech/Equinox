import { createContext, lazy, Suspense, useContext, useEffect, useMemo, useState } from "react";
import { ArrowRight, Copy, Check, ExternalLink, Flame, Repeat, Coins, Landmark } from "lucide-react";
import cfg from "../config/treasury.json";
import { FundingBanner, SpreadBanner, DeltaTile, EquitiesArt, CommoditiesArt, FxArt } from "./art.js";
import type { Treasury, WalletView, Claims, History, Burns, PairView } from "../api/_treasury.js";
const Docs = lazy(() => import("./Docs.js"));

type Opp = {
  market: string; assetClass: string; hlFundingApr: number; lighterFundingApr: number; fundingGapApr: number;
  shortVenue: string; longVenue: string; priceGapBps: number; richVenue: string; liquidityUsd: number;
};
type Feed = { updatedAt: number; summary: { markets: number; classes: Record<string, number>; topFiveGapApr: number }; opportunities: Opp[] };

const SYMBOL = cfg.token.symbol;
/** $EQX's mint: empty until launch. The server finds it on chain (the fee wallet's pump.fun coin) and sends it with
 *  the treasury; until that arrives, config's token.mint (empty unless set by hand). */
const MintContext = createContext<string>(cfg.token.mint);
const useMint = () => useContext(MintContext);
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
const day = (t: number) => new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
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
  const MINT = useMint();
  return (
    <header className={`hero-top ${light ? "" : "plain"}`}>
      <a href="#/" aria-label="Equinox home"><Wordmark light={light} /></a>
      <nav className="topnav" aria-label="Sections">{NAV.map(([l, h]) => <a key={h} href={h}>{l}</a>)}</nav>
      <div className="top-right">
        {X_URL && <a className={`xbtn ${light ? "" : "dark"}`} href={X_URL} target="_blank" rel="noreferrer" aria-label="Equinox on X"><XMark /></a>}
        {MINT ? <a className={`btn ${light ? "white" : "dark"}`} href={`https://pump.fun/coin/${MINT}`} target="_blank" rel="noreferrer">BUY ${SYMBOL}</a> : <span className={`btn ${light ? "white" : "dark"}`} aria-disabled="true">${SYMBOL} · SOON</span>}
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
  const MINT = useMint();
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

/** True when a funding total reaches back less than the full 12 months. */
const partial = (since: number) => Date.now() - since < 360 * 86_400_000;

function WalletCard({ w }: { w: WalletView }) {
  const isDesk = w.role === "strategy";
  const Icon = w.role === "fees" ? Coins : w.role === "buyback" ? Flame : Landmark;
  const pnl = (w.equityUsd ?? 0) - (w.depositedUsd ?? 0);
  const MINT = useMint();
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
              <div><dt>{w.fundingScope === "open-legs" ? "Funding, open legs" : w.fundingSinceMs && partial(w.fundingSinceMs) ? `Funding since ${day(w.fundingSinceMs)}` : "Funding, 12 mo"}</dt><dd>{w.fundingUsd != null ? usd(w.fundingUsd) : "—"}</dd></div>
              <div><dt>Open legs</dt><dd>{w.positions?.length ?? 0}</dd></div>
            </dl>
            {!!w.positions?.length && (
              <ul className="legs">
                {w.positions.map((p) => (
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
        <p className="wempty">{w.status === "error" ? (w.issue ?? `Address set, but it can't be read right now: ${w.error}`) : w.note}</p>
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

/** Every open pair: both legs, the funding they've earned and how far the nearer leg is from liquidation. */
function Pairs({ pairs }: { pairs: PairView[] }) {
  const leg = (p: PairView, side: "long" | "short") => p.legs.find((l) => l.side === side);
  return (
    <div className="table-wrap">
      <table>
        <thead><tr><th>Market</th><th>Short</th><th>Long</th><th className="num">Size</th><th className="num">Funding earned</th><th className="num">To liquidation</th></tr></thead>
        <tbody>
          {!pairs.length && <tr><td colSpan={6} className="muted">No open pairs right now.</td></tr>}
          {pairs.map((p) => (
            <tr key={p.market}>
              <td><b>{p.market}</b>{!p.hedged && <span className="side short"> UNHEDGED</span>}</td>
              {(["short", "long"] as const).map((side) => {
                const l = leg(p, side);
                return <td key={side}>{l ? <><span className="venue">{l.venue}</span> <span className="muted">{usd(l.sizeUsd)}</span></> : "—"}</td>;
              })}
              <td className="num">{usd(p.sizeUsd)}</td>
              <td className={`num ${p.fundingUsd >= 0 ? "gap" : ""}`}>{usd(p.fundingUsd)}</td>
              <td className="num">{p.liqDistancePct != null ? `${p.liqDistancePct.toFixed(1)}%` : "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Desk P&L over time, one line, with a crosshair readout. */
function PnlChart({ h }: { h: History | null }) {
  const [hover, setHover] = useState<number | null>(null);
  const pts = h?.points ?? [];
  if (pts.length < 2) return <div className="spark-empty">{h ? "No P&L history yet." : "Reading P&L history…"}</div>;
  const W = 600, H = 110, pad = 6;
  const t0 = pts[0].t, t1 = pts[pts.length - 1].t;
  const vals = pts.map((p) => p.pnlUsd);
  const lo = Math.min(0, ...vals), hi = Math.max(0, ...vals);
  const x = (t: number) => pad + ((t - t0) / (t1 - t0 || 1)) * (W - 2 * pad);
  const y = (v: number) => H - pad - ((v - lo) / (hi - lo || 1)) * (H - 2 * pad);
  const line = pts.map((p, i) => `${i ? "L" : "M"}${x(p.t).toFixed(1)} ${y(p.pnlUsd).toFixed(1)}`).join(" ");
  const cur = hover != null ? pts[hover] : pts[pts.length - 1];
  const onMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const t = t0 + ((e.clientX - r.left) / r.width) * (t1 - t0);
    let best = 0;
    pts.forEach((p, i) => { if (Math.abs(p.t - t) < Math.abs(pts[best].t - t)) best = i; });
    setHover(best);
  };
  return (
    <div className="pnl-chart">
      <div className="pnl-read"><b className={cur.pnlUsd >= 0 ? "up" : "down"}>{usd(cur.pnlUsd)}</b> <span className="muted">{day(cur.t)}</span></div>
      <svg className="spark" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={`Desk P&L, ${day(t0)} to ${day(t1)}: ${usd(vals[vals.length - 1])}`} onMouseMove={onMove} onMouseLeave={() => setHover(null)}>
        <line x1={pad} x2={W - pad} y1={y(0)} y2={y(0)} stroke="var(--line-strong)" strokeWidth="1" vectorEffect="non-scaling-stroke" />
        <path d={line} fill="none" stroke="var(--teal)" strokeWidth="2" vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
        {hover != null && <line x1={x(cur.t)} x2={x(cur.t)} y1={pad} y2={H - pad} stroke="var(--muted)" strokeWidth="1" vectorEffect="non-scaling-stroke" />}
      </svg>
      <p className="fine">From {h!.sources.join(" and ")}: trading and funding P&amp;L, transfers left out.</p>
    </div>
  );
}

/** Each burn of $EQX by the buyback wallet, newest first, linked to Solscan. */
function BurnList({ b }: { b: Burns | null }) {
  if (!b) return <div className="spark-empty">Reading burns…</div>;
  if (!b.tracking) return <div className="spark-empty">Starts with the first buyback.</div>;
  if (!b.burns.length) return <div className="spark-empty">No burns yet.</div>;
  return (
    <ul className="burns">
      {b.burns.map((x) => (
        <li key={x.signature}>
          <span className="muted">{day(x.t)}</span>
          <b>{amt(x.tokens, 0)} ${SYMBOL}</b>
          <a className="ext" href={x.url} target="_blank" rel="noreferrer" aria-label={`Burn on ${day(x.t)} on Solscan`}><ExternalLink size={13} /></a>
        </li>
      ))}
      {!b.complete && <li className="fine">Older burns are on Solscan.</li>}
    </ul>
  );
}

function Home({ feed, ferr, t, terr, cl, hist, burns }: { feed: Feed | null; ferr: string; t: Treasury | null; terr: string; cl: Claims | null; hist: History | null; burns: Burns | null }) {
  const split = cfg.profitSplit;
  const MINT = useMint();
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
              <h1>Every trade<br />funds the desk.</h1>
              <p className="lede">${SYMBOL}'s creator fees fund a market-neutral desk on Hyperliquid and Lighter. {cfg.profitSplit.buybackBurnPct}% of its profit buys and burns ${SYMBOL}. {cfg.profitSplit.compoundPct}% stays on the desk.</p>
              <div className="hero-ctas">
                <a className="btn white arrow" href="#wallets">VIEW THE WALLETS <span className="circle"><ArrowRight size={14} /></span></a>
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
            ["Funding collected", t && t.desks.live ? usd(t.desks.fundingUsd) : "—", "Hyperliquid 12 months, Lighter open legs"],
            [`$${SYMBOL} burned`, t?.token.burned != null ? amt(t.token.burned, 0) : "—", t?.token.burnedPct != null ? `${t.token.burnedPct.toFixed(3)}% of supply` : "starts with the first buyback"],
            ["Profit split", `${split.buybackBurnPct} / ${split.compoundPct}`, "burn / compound"],
          ].map(([k, v, s]) => (
            <div key={k}><span className="caps left">{k}</span><b>{v}</b><small className="muted">{s}</small></div>
          ))}
        </div>
        {terr && <p className="fine center-text">{terr}</p>}
        {t && <p className="fine center-text">Read live from Solana, Hyperliquid and Lighter · updated {ago(t.updatedAt)}{t.bot?.mode === "live" && t.bot.lastStepAt ? ` · desk bot last ran ${ago(t.bot.lastStepAt)}` : ""}</p>}
      </section>

      <section className="sec center" id="how">
        <Pill>WHERE THE MONEY GOES</Pill>
        <h2 className="fade">Follow the fees.</h2>
        <div className="flowline">
          {[
            [<Coins key="a" size={18} />, "Creator fee", `pump.fun pays it on every $${SYMBOL} trade, in SOL.`],
            [<Landmark key="b" size={18} />, "Fee wallet", "Claims the fees. Sends SOL to Hyperliquid and USDC to Lighter."],
            [<Repeat key="c" size={18} />, "The desks", "Short where funding is high. Long where it's low. Same size."],
            [<Flame key="d" size={18} />, `${split.buybackBurnPct}% burned`, `Profit buys $${SYMBOL} on the open market. Then it's burned.`],
            [<ArrowRight key="e" size={18} />, `${split.compoundPct}% compounds`, "The rest stays on the desks and trades next time."],
          ].map(([icon, h, p], i) => (
            <div className="fstep" key={i}>
              <span className="fnum">{icon}</span>
              <b>{h}</b>
              <p className="muted">{p}</p>
            </div>
          ))}
        </div>
        <a className="text-link" href="#/docs?s=flow">Read how it works →</a>
      </section>

      <section className="sec" id="wallets">
        <div className="split-head">
          <div>
            <Pill>THE WALLETS</Pill>
            <h2 className="fade">See every<br />wallet.</h2>
          </div>
          <div className="right-col">
            <p className="muted">Every Equinox wallet, read live. Each address appears as its wallet goes live.</p>
            <span className="live-pill"><i /> LIVE <em>|</em> UPDATES {t ? ago(t.updatedAt).toUpperCase() : "…"}</span>
          </div>
        </div>
        <h3 className="wgroup">Treasury on Solana</h3>
        <div className="wgrid">{treasuryWallets.map((w) => <WalletCard key={w.id} w={w} />)}</div>
        <h3 className="wgroup">Trading desks</h3>
        <div className="wgrid">{desks.map((w) => <WalletCard key={w.id} w={w} />)}</div>
        {!!t?.desks.live && (
          <>
            <h3 className="wgroup">Open pairs</h3>
            <Pairs pairs={t.pairs} />
            <h3 className="wgroup">Desk P&amp;L</h3>
            <PnlChart h={hist} />
          </>
        )}
        <h3 className="wgroup">Burns</h3>
        <BurnList b={burns} />
      </section>

      <section className="sec" id="engines">
        <div className="split-head">
          <div>
            <Pill>INSIDE THE DESK</Pill>
            <h2 className="fade">Inside<br />the desk.</h2>
          </div>
          <div className="right-col">
            <p className="muted">One market. Two venues. Opposite sides. Price moves cancel. The gap pays.</p>
            <span className="live-pill"><i /> LIVE <em>|</em> UPDATES {feed ? ago(feed.updatedAt).toUpperCase() : "…"}</span>
          </div>
        </div>
        <div className="engine-grid">
          <div className="engine-card">
            {[
              ["ENGINE 01", "Funding arbitrage", <FundingBanner key="1" />, "SHORT THE VENUE PAYING MORE FUNDING. LONG THE OTHER. COLLECT THE GAP EVERY HOUR."],
              ["ENGINE 02", "Cross-venue spread", <SpreadBanner key="2" />, "SAME MARKET, TWO PRICES. SELL THE RICH SIDE. BUY THE CHEAP SIDE. CLOSE WHEN THEY MEET."],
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
            <p>Average funding gap of the top 5 liquid pairs. Yearly, before costs.</p>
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
            <h2 className="fade">See what<br />the desk sees.</h2>
          </div>
        </div>
        <Board feed={feed} err={ferr} limit={10} />
      </section>

      <section className="sec center">
        <Pill>VENUES</Pill>
        <h2 className="fade">Two venues live. Two next.</h2>
        <div className="venues four">
          {[
            ["HL", "Hyperliquid", "Desk A · Stock, metal and FX perps. Live.", false],
            ["LT", "Lighter", "Desk B · Zero trading fees. Live.", false],
            ["DR", "Drift", "Desk C · Solana perps. Next.", true],
            ["AS", "Aster", "Desk D · More pairs, more gaps. Next.", true],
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
            <h2>Check it<br />yourself.</h2>
            <p>Every wallet is public. Claims land in the fee wallet. Desk equity comes straight from Hyperliquid and Lighter. Every burn lowers ${SYMBOL}'s supply on chain. The desk's keys can trade. They can't withdraw.</p>
            {MINT ? (
              <a className="btn glass arrow" href={`https://solscan.io/token/${MINT}`} target="_blank" rel="noreferrer">${SYMBOL} ON SOLSCAN <span className="circle"><ArrowRight size={14} /></span></a>
            ) : (
              <span className="btn glass">${SYMBOL} · LAUNCHING ON SOLANA</span>
            )}
          </div>
          <div className="nav-card">
            <span className="caps left">KNOW THE RULES</span>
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
  const { data: hist } = usePoll<History>("/api/history", 3_600_000);
  const { data: burns } = usePoll<Burns>("/api/burns", 600_000);
  const MINT = t ? t.token.mint : cfg.token.mint; // the server's answer wins, empty included (a flagged mint)
  return (
    <MintContext.Provider value={MINT}>
      <main>{route.page === "docs"
        ? <div className="docs-page"><TopNav light={false} /><Suspense fallback={<p className="fine center-text">Loading the docs…</p>}><Docs section={route.section} /></Suspense></div>
        : <Home feed={feed} ferr={ferr} t={t} terr={terr} cl={cl} hist={hist} burns={burns} />}</main>
      <footer className="foot">
        <div className="foot-left">
          <a href="#/"><Wordmark light /></a>
          <nav className="foot-nav" aria-label="Footer">{NAV.map(([l, h]) => <a key={h} href={h}>{l}</a>)}{X_URL && <a href={X_URL} target="_blank" rel="noreferrer">X ↗</a>}{MINT && <a href={`https://pump.fun/coin/${MINT}`} target="_blank" rel="noreferrer">pump.fun ↗</a>}{MINT && <a href={`https://dexscreener.com/solana/${MINT}`} target="_blank" rel="noreferrer">DexScreener ↗</a>}</nav>
        </div>
        <div className="foot-right">
          <span>${SYMBOL} is a memecoin, not an investment. Perps carry risk. Past profit doesn't promise future profit.</span>
          <span>© 2026 EQUINOX</span>
        </div>
      </footer>
    </MintContext.Provider>
  );
}
