// Equinox, the Elysium edition. One page: the hero, the numbers, the horizon, how it works, the desk, the wallets,
// the burns, the trust model and the questions. Every number on it is read live from /api/elysium (Elysium, Montra,
// the bot's ledger, Hyperliquid and Lighter), /api/opportunities and /api/history. Nothing is invented: before
// launch a figure reads "—" with the reason under it.
import { lazy, Suspense, useEffect, useMemo, useState, type ReactNode } from "react";
import ed from "../config/elysium.json";
import treasury from "../config/treasury.json";
import type { ElysiumState } from "../api/_elysium.js";
import type { History, PairView, Treasury, WalletView } from "../api/_treasury.js";
const Docs = lazy(() => import("./Docs.js"));

type Opp = { market: string; assetClass: string; hlFundingApr: number; lighterFundingApr: number; fundingGapApr: number; shortVenue: string; longVenue: string; priceGapBps: number; liquidityUsd: number };
type Feed = { updatedAt: number; summary: { markets: number; classes: Record<string, number>; topFiveGapApr: number }; opportunities: Opp[] };
export type Ely = ElysiumState & { desks: Treasury | { error: string } };

export const SYMBOL = ed.token.symbol;
export const SPLIT = treasury.profitSplit;
const X_URL = ed.token.x;

// ---------------------------------------------------------------------- formatting
export const usd = (n: number, d = 2) => {
  const a = Math.abs(n), s = n < 0 ? "−" : "";
  return a >= 1e6 ? `${s}$${(a / 1e6).toFixed(2)}M` : a >= 1e4 ? `${s}$${(a / 1e3).toFixed(1)}K` : `${s}$${a.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d })}`;
};
const amt = (n: number, d = 2) => n.toLocaleString("en-US", { maximumFractionDigits: d });
const compact = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : amt(n, 2));
const short = (a: string) => (a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);
const ago = (t: number) => {
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)}m ago` : s < 86400 ? `${Math.round(s / 3600)}h ago` : `${Math.round(s / 86400)}d ago`;
};
const day = (t: number) => new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });

function usePoll<T>(url: string, ms: number) {
  const [data, setData] = useState<T | null>(null);
  const [err, setErr] = useState("");
  useEffect(() => {
    let alive = true;
    const load = () => fetch(url).then((r) => r.json()).then((j) => alive && (j.error ? setErr(j.error) : (setData(j), setErr("")))).catch(() => alive && setErr("Live data is unavailable right now."));
    load();
    const t = setInterval(load, ms);
    return () => { alive = false; clearInterval(t); };
  }, [url, ms]);
  return { data, err };
}

/** Adds `.in` to every `.reveal` once it scrolls into view. Re-scans when the page or its data changes. */
function useReveal(deps: unknown[]) {
  useEffect(() => {
    const els = [...document.querySelectorAll<HTMLElement>(".reveal:not(.in)")];
    if (!("IntersectionObserver" in window) || matchMedia("(prefers-reduced-motion: reduce)").matches) { els.forEach((e) => e.classList.add("in")); return; }
    const io = new IntersectionObserver((entries) => entries.forEach((e) => { if (e.isIntersecting) { e.target.classList.add("in"); io.unobserve(e.target); } }), { rootMargin: "0px 0px -6% 0px", threshold: 0.05 });
    els.forEach((e) => io.observe(e));
    return () => io.disconnect();
  }, deps); // eslint-disable-line react-hooks/exhaustive-deps
}

/** "#/docs?s=…" is the docs page; anything else is home, where "#id" scrolls to a section. */
function useRoute() {
  const read = () => {
    const h = location.hash;
    if (h.startsWith("#/docs")) return { page: "docs" as const, section: new URLSearchParams(h.split("?")[1] ?? "").get("s"), anchor: null as string | null };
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

// ---------------------------------------------------------------------- marks
/** The disc: day on the left, night on the right, the horizon through the middle. */
export function Disc({ size = 18 }: { size?: number }) {
  return (
    <svg viewBox="0 0 20 20" width={size} height={size} aria-hidden="true" className="disc">
      <circle cx="10" cy="10" r="8.6" fill="none" stroke="currentColor" strokeWidth="1.2" />
      <path d="M10 1.4 A8.6 8.6 0 0 1 10 18.6 Z" fill="currentColor" />
    </svg>
  );
}

function Wordmark() {
  return <span className="wordmark"><Disc /> Equinox</span>;
}

const NAV: [string, string][] = [["How it works", "#how"], ["Desk", "#desk"], ["Wallets", "#wallets"], ["Burns", "#burns"], ["Docs", "#/docs"]];

function TopNav({ ely, solid }: { ely: Ely | null; solid: boolean }) {
  const [scrolled, setScrolled] = useState(false);
  useEffect(() => {
    const on = () => setScrolled(scrollY > 40);
    on();
    addEventListener("scroll", on, { passive: true });
    return () => removeEventListener("scroll", on);
  }, []);
  const buy = ely?.token.montraUrl;
  return (
    <header className={`nav ${solid || scrolled ? "solid" : ""}`}>
      <a href="#/" className="nav-home" aria-label="Equinox home"><Wordmark /></a>
      <nav aria-label="Sections">{NAV.map(([l, h]) => <a key={h} href={h}>{l}</a>)}</nav>
      {buy ? <a className="nav-cta" href={buy} target="_blank" rel="noreferrer">Buy ${SYMBOL}</a> : <span className="nav-cta quiet">${SYMBOL} · Montra soon</span>}
    </header>
  );
}

function Copy({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false);
  return (
    <button className="copy" aria-label={`Copy ${label}`} onClick={() => navigator.clipboard?.writeText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 1400); })}>
      {done ? "Copied" : "Copy"}
    </button>
  );
}

const Ext = ({ href, children, label }: { href: string; children: ReactNode; label?: string }) => <a className="ext" href={href} target="_blank" rel="noreferrer" aria-label={label}>{children}<span aria-hidden="true"> ↗</span></a>;
export const Eyebrow = ({ children }: { children: ReactNode }) => <span className="eyebrow">{children}</span>;

// ---------------------------------------------------------------------- sections
function Hero() {
  return (
    <section className="hero" aria-label="Equinox">
      <picture>
        <source media="(max-width: 900px)" srcSet="/photos/horizon-1200.jpg" />
        <img src="/photos/horizon-2400.jpg" alt="The sun on the horizon over a calm sea at dusk" className="hero-img" fetchPriority="high" />
      </picture>
      <div className="hero-shade" aria-hidden="true" />
      <div className="hero-copy">
        <Eyebrow>${SYMBOL} · Montra on Elysium</Eyebrow>
        <h1>Every trade funds the desk.</h1>
        <p>${SYMBOL}'s creator fees fund a market-neutral desk on Hyperliquid and Lighter, and {SPLIT.buybackBurnPct}% of its profit buys ${SYMBOL} on Elysium and burns it.</p>
      </div>
      <a className="hero-cue" href="#numbers" aria-label="Scroll to the numbers"><span /></a>
      <small className="credit">Photo: BehindTheTmuna, Unsplash</small>
    </section>
  );
}

function Figures({ ely, feed }: { ely: Ely | null; feed: Feed | null }) {
  const desks = ely && !("error" in ely.desks) ? ely.desks : null;
  const live = !!desks && desks.desks.live > 0;
  const cells: [string, string, string][] = [
    ["Creator fees collected", ely?.vault ? amt(ely.vault.claimed, 2) : "—", ely?.vault ? `HYPE in the fee vault${ely.hypeUsd ? ` · ${usd(ely.vault.claimed * ely.hypeUsd, 0)}` : ""}` : "starts at launch on Montra"],
    ["Desk equity", live ? usd(desks!.desks.equityUsd) : "—", live ? `${desks!.desks.live} desks live` : "funded from the first fees"],
    ["Desk P&L", live && desks!.desks.depositedUsd ? usd(desks!.desks.pnlUsd) : "—", live ? `on ${usd(desks!.desks.depositedUsd, 0)} funded` : "after the first trades"],
    [`$${SYMBOL} burned`, ely?.engine && ely.launched ? compact(ely.engine.burned) : "—", ely?.launched && ely.token.burnedPct != null ? `${ely.token.burnedPct.toFixed(3)}% of supply at 0x…dEaD` : "with the first profit"],
    ["Best funding gaps", feed ? `${feed.summary.topFiveGapApr.toFixed(1)}%` : "…", "a year, top five liquid pairs, live"],
  ];
  return (
    <section className="figures" id="numbers" aria-live="polite">
      <div className="wrap">
        <div className="fig-grid">
          {cells.map(([k, v, s], i) => (
            <div className="fig reveal" style={{ transitionDelay: `${i * 60}ms` }} key={k}>
              <span className="fig-k">{k}</span>
              <b className="fig-v">{v}</b>
              <span className="fig-s">{s}</span>
            </div>
          ))}
        </div>
        <p className="fine center">Read live from Elysium, Montra, Hyperliquid and Lighter{ely ? ` · updated ${ago(ely.updatedAt)}` : ""}.</p>
      </div>
    </section>
  );
}

/** The giant wordmark on a split horizon: ink on the day half, paper on the night half. */
function Horizon() {
  return (
    <section className="horizon" aria-label="Level, like the horizon">
      <div className="horizon-word" aria-hidden="true">
        <span className="hw day">Equinox</span>
        <span className="hw night">Equinox</span>
      </div>
      <p className="horizon-line reveal">Long on one venue, short on the other. <em>Level, like the horizon.</em></p>
    </section>
  );
}

const STEPS: [string, string, string][] = [
  ["01", "Trade", `Every $${SYMBOL} trade on Montra pays a creator fee in HYPE. It goes to the fee vault, locked in as the only recipient at launch.`],
  ["02", "Release", "The operator releases fees from the vault to one bridge wallet, under a per-run cap and a cooldown the contract enforces."],
  ["03", "Bridge", "Relay carries them off Elysium: USDC on Hyperliquid for Desk A, USDC on Arbitrum into Lighter for Desk B."],
  ["04", "Earn", "The desk shorts the venue paying more funding and longs the other, same size. Price moves cancel. The gap pays."],
  ["05", "Return", `${SPLIT.buybackBurnPct}% of profit rides Relay back to Elysium as HYPE, into the burn engine. ${SPLIT.compoundPct}% stays on the desk.`],
  ["06", "Burn", `The engine buys $${SYMBOL} in its Montra pool and sends it to 0x…dEaD. It has no way to send HYPE anywhere else.`],
];

function How() {
  return (
    <section className="how" id="how">
      <div className="wrap">
        <header className="sec-head reveal">
          <Eyebrow>How it works</Eyebrow>
          <h2>Follow the fees.</h2>
        </header>
        <div className="how-grid">
          <figure className="photo day reveal">
            <img src="/photos/day.jpg" alt="The sun half below the sea horizon under an orange sky" loading="lazy" />
            <figcaption><b>By day,</b> fees go to work.<small>Photo: Samuel Yongbo Kwon, Unsplash</small></figcaption>
          </figure>
          <ol className="steps">
            {STEPS.map(([n, h, p], i) => (
              <li className="reveal" style={{ transitionDelay: `${i * 50}ms` }} key={n}><span className="n">{n}</span><div><b>{h}</b><p>{p}</p></div></li>
            ))}
          </ol>
          <figure className="photo night reveal">
            <img src="/photos/night.jpg" alt="A full moon over a dark sea" loading="lazy" />
            <figcaption><b>By night,</b> profit burns ${SYMBOL}.<small>Photo: Patrick Schöpflin, Unsplash</small></figcaption>
          </figure>
        </div>
        <a className="text-link reveal" href="#/docs?s=flow">The full walkthrough →</a>
      </div>
    </section>
  );
}

/** Desk P&L over time: one line, a hairline at zero, a readout that follows the pointer. */
function PnlChart({ h }: { h: History | null }) {
  const [hover, setHover] = useState<number | null>(null);
  const pts = h?.points ?? [];
  if (pts.length < 2) return <div className="empty">{h ? "The P&L line starts with the desks' first trades." : "Reading P&L history…"}</div>;
  const W = 800, H = 200, pad = 8;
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
    <div className="pnl">
      <div className="pnl-read"><b>{usd(cur.pnlUsd)}</b><span>{day(cur.t)}</span></div>
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={`Desk P&L from ${day(t0)} to ${day(t1)}: ${usd(vals[vals.length - 1])}`} onMouseMove={onMove} onMouseLeave={() => setHover(null)}>
        <line x1={pad} x2={W - pad} y1={y(0)} y2={y(0)} className="zero" vectorEffect="non-scaling-stroke" />
        <path d={line} className="line" vectorEffect="non-scaling-stroke" />
        {hover != null && <line x1={x(cur.t)} x2={x(cur.t)} y1={pad} y2={H - pad} className="cross" vectorEffect="non-scaling-stroke" />}
      </svg>
      <p className="fine">From {h!.sources.join(" and ")}: trading and funding P&amp;L, deposits left out.</p>
    </div>
  );
}

function Spreads({ feed, err }: { feed: Feed | null; err: string }) {
  const rows = useMemo(() => (feed?.opportunities ?? []).filter((o) => o.liquidityUsd >= 250_000).slice(0, 8), [feed]);
  return (
    <div className="table-wrap">
      <table className="tbl">
        <thead><tr><th>Market</th><th className="num">Gap / yr</th><th>Short</th><th>Long</th><th className="num hide-s">Price gap</th><th className="num hide-s">Depth</th></tr></thead>
        <tbody>
          {!feed && <tr><td colSpan={6} className="muted">{err || "Reading funding on Hyperliquid and Lighter…"}</td></tr>}
          {feed && !rows.length && <tr><td colSpan={6} className="muted">No liquid gaps right now.</td></tr>}
          {rows.map((o) => (
            <tr key={o.market}>
              <td><b>{o.market}</b></td>
              <td className="num strong">{o.fundingGapApr.toFixed(1)}%</td>
              <td>{o.shortVenue}</td>
              <td>{o.longVenue}</td>
              <td className="num hide-s">{o.priceGapBps.toFixed(1)} bp</td>
              <td className="num hide-s muted">{usd(o.liquidityUsd, 0)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Pairs({ pairs }: { pairs: PairView[] }) {
  if (!pairs.length) return <div className="empty">No open pairs right now. The desk opens one when a gap clears its rules.</div>;
  return (
    <div className="table-wrap">
      <table className="tbl">
        <thead><tr><th>Market</th><th>Short</th><th>Long</th><th className="num">Size</th><th className="num">Funding earned</th><th className="num hide-s">To liquidation</th></tr></thead>
        <tbody>{pairs.map((p) => {
          const leg = (s: "long" | "short") => p.legs.find((l) => l.side === s);
          return (
            <tr key={p.market}>
              <td><b>{p.market}</b>{!p.hedged && <span className="warn"> unhedged</span>}</td>
              <td>{leg("short")?.venue ?? "—"}</td><td>{leg("long")?.venue ?? "—"}</td>
              <td className="num">{usd(p.sizeUsd, 0)}</td><td className="num">{usd(p.fundingUsd)}</td>
              <td className="num hide-s">{p.liqDistancePct != null ? `${p.liqDistancePct.toFixed(1)}%` : "—"}</td>
            </tr>
          );
        })}</tbody>
      </table>
    </div>
  );
}

function Desk({ ely, feed, ferr, hist }: { ely: Ely | null; feed: Feed | null; ferr: string; hist: History | null }) {
  const desks = ely && !("error" in ely.desks) ? ely.desks : null;
  return (
    <section className="desk dark" id="desk">
      <div className="wrap">
        <header className="sec-head split reveal">
          <div><Eyebrow>The desk</Eyebrow><h2>The desk, live.</h2></div>
          <p>One market, two venues, opposite sides. The desk earns the funding gap between Hyperliquid and Lighter, whichever way price goes.</p>
        </header>
        <div className="desk-grid">
          <div className="panel reveal">
            <h3>Funding spreads now</h3>
            <Spreads feed={feed} err={ferr} />
            <p className="fine">Gross yearly gaps before costs · depth is the smaller venue's open interest{feed ? ` · ${ago(feed.updatedAt)}` : ""}.</p>
          </div>
          <div className="panel reveal">
            <h3>Desk P&amp;L</h3>
            <PnlChart h={hist} />
          </div>
        </div>
        {desks && desks.desks.live > 0 && (
          <div className="panel reveal">
            <h3>Open pairs</h3>
            <Pairs pairs={desks.pairs} />
          </div>
        )}
      </div>
    </section>
  );
}

type Row = { key: string; label: string; where: string; address: string; value: string; url?: string; note: string };

function deskRows(desks: Treasury | null): Row[] {
  const venue: Record<string, string> = { hyperliquid: "Hyperliquid", lighter: "Lighter", drift: "Drift", aster: "Aster" };
  const list: WalletView[] = desks ? desks.wallets : (treasury.wallets.filter((w) => w.role === "strategy") as unknown as WalletView[]);
  return list.map((w) => ({
    key: w.id, label: w.label, where: venue[w.chain] ?? w.chain, address: w.address || "",
    value: w.status === "live" ? usd(w.equityUsd ?? 0) : w.planned ? "Next" : w.status === "error" ? "Can't read" : "—",
    url: w.explorer,
    note: w.planned ? `${venue[w.chain] ?? w.chain}. Next, once the first two desks are live.` : w.address ? `${w.positions?.length ?? 0} open legs` : w.chain === "hyperliquid" ? "Hyperliquid. Fees arrive as USDC through Relay." : "Lighter. Fees arrive as USDC from Arbitrum through Relay.",
  }));
}

function Wallets({ ely }: { ely: Ely | null }) {
  const desks = ely && !("error" in ely.desks) ? ely.desks : null;
  const chainRows: Row[] = ely?.deployed
    ? ely.wallets.map((w) => ({ key: w.id, label: w.label, where: "Elysium", address: w.address, value: w.hype != null ? `${amt(w.hype, 3)} HYPE` : "—", url: w.url, note: w.note }))
    : [
      { key: "vault", label: "Fee vault", where: "Elysium", address: "", value: "—", note: "Montra pays the creator fee here. Deploys before launch." },
      { key: "engine", label: "Burn engine", where: "Elysium", address: "", value: "—", note: `Buys $${SYMBOL} and sends it to 0x…dEaD. Deploys with the vault.` },
      { key: "bridge", label: "Bridge wallet", where: "Elysium", address: "", value: "—", note: "Sends released fees through Relay. Named in the vault." },
    ];
  const rows = [...chainRows, ...deskRows(desks)];
  return (
    <section className="wallets" id="wallets">
      <div className="wrap">
        <header className="sec-head split reveal">
          <div><Eyebrow>Every wallet</Eyebrow><h2>See every wallet.</h2></div>
          <p>The contracts on Elysium, the operator's wallets and both desks. Each address goes up the moment it exists, with its live balance.</p>
        </header>
        <div className="rows">
          {rows.map((r) => (
            <div className="row reveal" key={r.key}>
              <div className="row-a"><b>{r.label}</b><span>{r.where}</span></div>
              <div className="row-b">{r.address ? <><code>{short(r.address)}</code><Copy text={r.address} label={`${r.label} address`} />{r.url && <Ext href={r.url} label={`${r.label} on an explorer`}>Explorer</Ext>}</> : <code className="muted">{r.where === "Elysium" ? "Not deployed yet" : r.value === "Next" ? "Not opened yet" : "Address appears when funded"}</code>}</div>
              <div className="row-c">{r.value}</div>
              <p className="row-note">{r.note}</p>
            </div>
          ))}
        </div>
        {!!ely?.issues.length && <p className="fine warn-text">{ely.issues.join(" · ")}</p>}
      </div>
    </section>
  );
}

const STEP_LABEL: Record<string, string> = { claim: "Claimed", release: "Released", bridge: "Bridged", credit: "Credited", return: "Returned", "burn-fund": "Burn funded", burn: "Burned", authorize: "Authorized" };

function Burns({ ely }: { ely: Ely | null }) {
  const steps = (ely?.pipeline?.steps ?? []).filter((s) => ["bridge", "credit", "return", "burn-fund"].includes(s.step)).slice(0, 8);
  return (
    <section className="burns" id="burns">
      <div className="wrap">
        <header className="sec-head split reveal">
          <div><Eyebrow>Burns on Elysium</Eyebrow><h2>Every burn, on chain.</h2></div>
          <p>Each burn is one transaction from the burn engine: HYPE in, ${SYMBOL} bought on Montra, sent to the dead address. Each one links to the explorer.</p>
        </header>
        <div className="burn-total reveal">
          <div><span>Burned so far</span><b>{ely?.engine ? compact(ely.engine.burned) : "—"}</b><small>${SYMBOL}</small></div>
          <div><span>Spent on burns</span><b>{ely?.engine ? amt(ely.engine.spent, 2) : "—"}</b><small>{ely?.engine && ely.hypeUsd ? `HYPE · ${usd(ely.engine.spent * ely.hypeUsd, 0)}` : "HYPE"}</small></div>
          <div><span>Waiting to burn</span><b>{ely?.engine ? amt(ely.engine.balance, 2) : "—"}</b><small>HYPE in the engine</small></div>
        </div>
        <div className="table-wrap reveal">
          <table className="tbl">
            <thead><tr><th>When</th><th className="num">HYPE in</th><th className="num">${SYMBOL} burned</th><th>Transaction</th></tr></thead>
            <tbody>
              {!ely && <tr><td colSpan={4} className="muted">Reading Elysium…</td></tr>}
              {ely && !ely.burns.length && <tr><td colSpan={4} className="muted">The first burn appears here, with its Elysium transaction.</td></tr>}
              {ely?.burns.slice(0, 12).map((b) => (
                <tr key={b.tx}><td>{b.t ? day(b.t) : `block ${b.block}`}</td><td className="num">{amt(b.hypeIn, 3)}</td><td className="num strong">{compact(b.tokens)}</td><td><Ext href={b.url}>{short(b.tx)}</Ext></td></tr>
              ))}
            </tbody>
          </table>
        </div>
        {!!steps.length && (
          <>
            <h3 className="sub reveal">Bridges and returns</h3>
            <div className="table-wrap reveal">
              <table className="tbl">
                <thead><tr><th>When</th><th>Step</th><th className="hide-s">Leg</th><th className="num">Amount</th><th>Links</th></tr></thead>
                <tbody>{steps.map((s, i) => (
                  <tr key={i}>
                    <td>{day(s.t)}</td><td>{STEP_LABEL[s.step] ?? s.step}{s.state === "submitted" ? " · in flight" : s.state === "failed" ? " · failed" : ""}</td>
                    <td className="hide-s">{s.leg === "hyperliquid" ? "Hyperliquid" : s.leg === "arbitrum" ? "Lighter" : "—"}</td>
                    <td className="num">{s.asset === "HYPE" && s.amount ? `${amt(Number(BigInt(s.amount) / 10n ** 12n) / 1e6, 3)} HYPE` : s.asset === "USDC" && typeof s.detail.usd === "number" ? usd(s.detail.usd as number) : "—"}</td>
                    <td className="links">{s.url && <Ext href={s.url}>Tx</Ext>}{s.relayUrl && <Ext href={s.relayUrl}>Relay</Ext>}</td>
                  </tr>
                ))}</tbody>
              </table>
            </div>
          </>
        )}
      </div>
    </section>
  );
}

function Trust() {
  return (
    <section className="trust dark" id="trust">
      <img className="trust-bg" src="/photos/bluehour.jpg" alt="" loading="lazy" aria-hidden="true" />
      <div className="wrap">
        <header className="sec-head reveal">
          <Eyebrow>Trust</Eyebrow>
          <h2>What the chain enforces, and what it can't.</h2>
        </header>
        <div className="trust-grid">
          <div className="reveal">
            <h3>On Elysium, enforced by code</h3>
            <ul>
              <li>The fee vault is ${SYMBOL}'s only creator-fee recipient. Montra's hook lets only the recipient move that slot, and the vault has no function that does.</li>
              <li>Fees leave the vault only to the named bridge wallet, one capped release per cooldown.</li>
              <li>If the operator goes quiet for a week, anyone can push the vault's balance into the burn engine. Nobody can take it.</li>
              <li>The burn engine has no withdraw. Its HYPE can only buy ${SYMBOL} and send it to 0x…dEaD, with the operator's minimum out, a per-run cap and a cooldown.</li>
            </ul>
          </div>
          <div className="reveal">
            <h3>On Hyperliquid and Lighter, held by the operator</h3>
            <ul>
              <li>Elysium can't reach HyperCore or Lighter from a contract, so the desk's capital sits in accounts the operator controls. That part is custodial.</li>
              <li>The trading bot holds an agent key on Hyperliquid and an API key on Lighter: they trade and can't withdraw. The desks' main keys stay offline.</li>
              <li>Every desk address is public. Open it on Hyperliquid or Lighter and you see the same positions and equity as here.</li>
              <li>Profit comes home by a deliberate, capped step, logged with its Relay request and transactions in the public ledger.</li>
            </ul>
          </div>
        </div>
      </div>
      <small className="credit">Photo: Tyler Lastovich, Unsplash</small>
    </section>
  );
}

export const FAQ: [string, string][] = [
  ["Does anyone take a cut?", `No. 100% of $${SYMBOL}'s creator fees fund the desk. Desk profit splits ${SPLIT.buybackBurnPct}% burn, ${SPLIT.compoundPct}% compound. There is no team fee.`],
  ["Why Elysium?", `Montra launches $${SYMBOL} on Elysium with a Uniswap v4 pool and a creator fee paid in HYPE. That fee can be locked to a contract at launch, which is what the fee vault is.`],
  ["Is the desk custodial?", "Yes, the desk side is. Elysium can't hold or verify a Hyperliquid or Lighter position on chain, so the operator holds those accounts. The trading keys can't withdraw, the main keys are offline, and every account is public."],
  ["How do fees reach the desk?", "The operator releases them from the vault (capped, cooled down), and Relay bridges them: HYPE to USDC on Hyperliquid, and to USDC on Arbitrum for Lighter. Each bridge is logged with its Relay request."],
  ["How often does it burn?", `When booked profit reaches the distribution threshold, the operator bridges the ${SPLIT.buybackBurnPct}% share home. The engine then burns in capped runs, at most one an hour.`],
  ["What if the operator disappears?", "Fees left in the vault for a week can be sent into the burn engine by anyone. HYPE left in the engine for a day can be burned by anyone, in small runs. Neither path pays the caller."],
  ["Is this the pump.fun coin?", `The first Equinox was built for pump.fun on Solana; that edition lives on the main branch of the code. This is the Elysium edition: $${SYMBOL} on Montra, burned on Elysium.`],
  ["Is it audited?", "No. The contracts are small and tested against live Elysium, but unaudited. Size accordingly."],
];

function Faq() {
  return (
    <section className="faq" id="faq">
      <div className="wrap narrow">
        <header className="sec-head reveal"><Eyebrow>Questions</Eyebrow><h2>Questions, answered.</h2></header>
        {FAQ.map(([q, a]) => <details className="reveal" key={q}><summary>{q}<span aria-hidden="true" /></summary><p>{a}</p></details>)}
        <a className="text-link reveal" href="#/docs">Read the docs →</a>
      </div>
    </section>
  );
}

function Footer({ ely }: { ely: Ely | null }) {
  return (
    <footer className="foot dark">
      <div className="wrap">
        <p className="foot-line">Equinox is a memecoin whose trading fees run a market-neutral desk, and whose desk profit burns the coin.</p>
        <div className="foot-row">
          <a href="#/" className="foot-mark" aria-label="Equinox home"><Wordmark /></a>
          <nav aria-label="Footer">
            {NAV.map(([l, h]) => <a key={h} href={h}>{l}</a>)}
            {ely?.token.montraUrl && <a href={ely.token.montraUrl} target="_blank" rel="noreferrer">Montra ↗</a>}
            {X_URL && <a href={X_URL} target="_blank" rel="noreferrer">X ↗</a>}
          </nav>
        </div>
        <div className="foot-fine">
          <span>${SYMBOL} is a memecoin, not an investment. Perps carry risk; burns depend on profit, and there may be none. Unaudited.</span>
          <span>Photography from Unsplash: BehindTheTmuna, Samuel Yongbo Kwon, Patrick Schöpflin, Tyler Lastovich.</span>
        </div>
      </div>
    </footer>
  );
}

export default function App() {
  const route = useRoute();
  const { data: ely, err: eerr } = usePoll<Ely>("/api/elysium", 60_000);
  const { data: feed, err: ferr } = usePoll<Feed>("/api/opportunities", 60_000);
  const { data: hist } = usePoll<History>("/api/history", 3_600_000);
  useReveal([route.page, route.section, !!ely, !!feed]);
  return (
    <>
      <TopNav ely={ely} solid={route.page === "docs"} />
      <main>
        {route.page === "docs" ? (
          <Suspense fallback={<p className="fine center pad">Loading the docs…</p>}><Docs section={route.section} ely={ely} /></Suspense>
        ) : (
          <>
            <Hero />
            <Figures ely={ely} feed={feed} />
            {eerr && <p className="fine center">{eerr}</p>}
            <Horizon />
            <How />
            <Desk ely={ely} feed={feed} ferr={ferr} hist={hist} />
            <Wallets ely={ely} />
            <Burns ely={ely} />
            <Trust />
            <Faq />
          </>
        )}
      </main>
      <Footer ely={ely} />
    </>
  );
}
