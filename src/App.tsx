import { useEffect, useMemo, useState } from "react";
import { ArrowRight, Wallet as WalletIcon, X, LoaderCircle, Check, LineChart, PiggyBank } from "lucide-react";
import { wallets, watchWallets, connect, ensureElysium, walletError, type Wallet } from "./wallet.js";
import { vaultState, navHistory, position, deposit, redeem, vaultLive, type VaultState } from "./vault.js";
import { VAULT, explorerAddress } from "./config.js";
import { EquitiesArt, CommoditiesArt, FxArt, FundingBanner, SpreadBanner, RewardsBanner, DeltaTile, MintArt, HoldArt, RedeemArt } from "./art.js";

type Opp = {
  market: string; assetClass: string; hlFundingApr: number; lighterFundingApr: number; fundingGapApr: number;
  shortVenue: string; longVenue: string; priceGapBps: number; richVenue: string; liquidityUsd: number;
};
type Feed = {
  updatedAt: number;
  summary: { markets: number; classes: Record<string, number>; topFiveGapApr: number };
  benchmarks?: { tbill?: { rate: number; date: string }; savings?: { rate: number } };
  opportunities: Opp[];
};

const usd = (n: number) => (n >= 1e6 ? `$${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `$${(n / 1e3).toFixed(1)}K` : `$${n.toFixed(0)}`);
const units = (v: bigint, d = 6, f = 2) => (Number(v) / 10 ** d).toLocaleString("en-US", { minimumFractionDigits: f, maximumFractionDigits: f });
const parse = (s: string, d = 6) => {
  if (!/^\d+(\.\d{0,6})?$/.test(s.trim())) throw Error("Enter an amount like 250 or 99.5.");
  const [a, b = ""] = s.trim().split(".");
  return BigInt(a) * 10n ** BigInt(d) + BigInt(b.padEnd(d, "0").slice(0, d));
};
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const ago = (t: number) => {
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  return s < 60 ? `${s}s ago` : `${Math.round(s / 60)}m ago`;
};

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

function useFeed() {
  const [feed, setFeed] = useState<Feed | null>(null);
  const [err, setErr] = useState("");
  useEffect(() => {
    let alive = true;
    const load = () =>
      fetch("/api/opportunities")
        .then((r) => r.json())
        .then((j) => alive && (j.error ? setErr(j.error) : (setFeed(j), setErr(""))))
        .catch(() => alive && setErr("Market data is unavailable right now."));
    load();
    const t = setInterval(load, 60_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, []);
  return { feed, err };
}
function useVault() {
  const [state, setState] = useState<VaultState | null>(null);
  const [history, setHistory] = useState<{ t: number; price: number }[]>([]);
  useEffect(() => {
    if (!vaultLive()) return;
    let alive = true;
    const load = () => {
      vaultState().then((s) => alive && setState(s)).catch(() => {});
      navHistory().then((h) => alive && setHistory(h)).catch(() => {});
    };
    load();
    const t = setInterval(load, 30_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, []);
  return { state, history };
}
function useNow(ms = 1000) {
  const [, set] = useState(0);
  useEffect(() => {
    const t = setInterval(() => set((n) => n + 1), ms);
    return () => clearInterval(t);
  }, [ms]);
}

function Pill({ children, dark = false }: { children: React.ReactNode; dark?: boolean }) {
  return <span className={`pill ${dark ? "dark" : ""}`}>{children}</span>;
}

function Sparkline({ points }: { points: { t: number; price: number }[] }) {
  if (points.length < 2) return <div className="spark-empty">The chart starts with the first value report.</div>;
  const min = Math.min(...points.map((p) => p.price)), max = Math.max(...points.map((p) => p.price));
  const t0 = points[0].t, t1 = points[points.length - 1].t;
  const xy = points.map((p) => [((p.t - t0) / Math.max(1, t1 - t0)) * 580 + 10, 100 - ((p.price - min) / Math.max(1e-9, max - min)) * 80]);
  const d = xy.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)} ${y.toFixed(1)}`).join(" ");
  return (
    <svg viewBox="0 0 600 110" className="spark" aria-label="NAV per share over time">
      <path d={`${d} L590 110 L10 110 Z`} fill="var(--cyan)" opacity=".08" />
      <path d={d} fill="none" stroke="var(--teal)" strokeWidth="2.5" strokeLinecap="round" />
    </svg>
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
              <th>Market</th>
              <th>Class</th>
              <th className="num">Funding gap / yr</th>
              <th>Short on</th>
              <th>Long on</th>
              <th className="num">Price gap</th>
              <th className="num">Depth</th>
            </tr>
          </thead>
          <tbody>
            {!feed && (
              <tr>
                <td colSpan={7} className="muted">
                  {err || "Reading funding rates…"}
                </td>
              </tr>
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

function Home({ feed, err, vault, history }: { feed: Feed | null; err: string; vault: VaultState | null; history: { t: number; price: number }[] }) {
  useNow(1000);
  const apy = vault?.apy7d ?? null;
  const headline = apy ?? feed?.summary.topFiveGapApr ?? null;
  const c = feed?.summary.classes;
  const b = feed?.benchmarks;
  const compare = [
    { name: "Equinox RWA", tag: apy != null ? "Funding · spread · rewards" : "Live funding gap, top 5", rate: headline, icon: null, primary: true },
    { name: "US Treasury bills", tag: b?.tbill ? `US Treasury, ${b.tbill.date}` : "US Treasury", rate: b?.tbill?.rate ?? null, icon: <LineChart size={15} /> },
    { name: "Bank savings", tag: "FDIC national average", rate: b?.savings?.rate ?? null, icon: <PiggyBank size={15} /> },
  ];
  const maxRate = Math.max(1, ...compare.map((x) => x.rate ?? 0));
  return (
    <>
      <section className="hero-wrap">
        <div className="hero">
          <div className="columns" aria-hidden="true">
            {[62, 48, 74, 40, 58, 82, 36, 66, 50, 78, 44, 70, 56, 64].map((h, i) => (
              <i key={i} style={{ height: `${h}%` }} />
            ))}
          </div>
          <header className="hero-top">
            <a href="#/" aria-label="Equinox home">
              <Wordmark light />
            </a>
            <a className="btn white" href="#/app">START EARNING</a>
          </header>
          <div className="hero-body">
            <div className="hero-copy">
              <div className="products">
                <span className="product">
                  <Wordmark light /> <em>|</em> <b>Index</b> × <small>PERP DEX POINTS</small>
                  <i className="soon">SOON</i>
                </span>
                <span className="product on">
                  <Wordmark light /> <em>|</em> <b>RWA</b> × <small>STEADY YIELD</small>
                </span>
              </div>
              <h1>
                Market-neutral
                <br />
                yield on Elysium
              </h1>
              <p className="lede">Stocks, gold and FX perps, traded on both sides across perp DEXes. Deposit USDC on Elysium and earn the gaps between them.</p>
              <a className="btn white arrow" href="#engines">
                VIEW STRATEGY <span className="circle"><ArrowRight size={14} /></span>
              </a>
            </div>
            <div className="stat-cards">
              <div className="stat a">
                <span className="big">{headline != null ? `${headline.toFixed(2)}%` : "—"}</span>
                <span className="label">{apy != null ? "APY" : "LIVE GAP · TOP 5"}</span>
              </div>
              <div className="stat b">
                <span className="big">{vault ? `$${units(vault.totalAssets, vault.decimals, 0)}` : feed ? String(feed.summary.markets) : "—"}</span>
                <span className="label">{vault ? "TVL" : "RWA MARKETS"}</span>
              </div>
            </div>
          </div>
        </div>
      </section>

      <section className="sec center">
        <Pill>RWA MARKETS</Pill>
        <h2 className="fade">Trading real world asset markets</h2>
        <div className="markets">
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
        <p className="caps">MARKET-NEUTRAL ACROSS ALL · NO DIRECTIONAL BET ON ANY RWA MARKET</p>
      </section>

      <section className="sec">
        <div className="split-head">
          <div>
            <Pill>EQUINOX VS TRADFI</Pill>
            <h2>
              Steady yield —<br />
              built to beat the bank
            </h2>
          </div>
          <p className="muted">Hands-free RWA yield. No positions to run, no rewards to chase. The strategy compounds.</p>
        </div>
        <div className="compare">
          {compare.map((x) => (
            <div key={x.name} className={`row ${x.primary ? "primary" : ""}`}>
              <div className="who">
                {x.primary ? <span className="logo-tile"><DeltaMini /></span> : <span className="icon">{x.icon}</span>}
                <div>
                  <b>{x.name}</b>
                  {x.primary ? <span className="tag">{x.tag.toUpperCase()}</span> : <small className="muted">{x.tag}</small>}
                </div>
              </div>
              <div className="track"><span style={{ width: `${((x.rate ?? 0) / maxRate) * 100}%` }} /></div>
              <span className="rate">{x.rate != null ? `${x.rate.toFixed(2)}%` : "—"}</span>
            </div>
          ))}
        </div>
        <p className="banner-pill">✦ PLUS FUTURE REWARDS: EVERY REWARD THE VAULT EARNS IS SHARED ACROSS DEPOSITORS</p>
        <p className="caps center-text">{apy != null ? "EQS = EQUINOX VAULT SHARE · APY FROM THE LAST 7 DAYS OF NAV" : "EQUINOX FIGURE IS TODAY'S AVERAGE FUNDING GAP ACROSS THE 5 BEST LIQUID PAIRS, BEFORE COSTS · NOT A RETURN"}</p>
      </section>

      <section className="sec" id="engines">
        <div className="split-head">
          <div>
            <Pill>INSIDE THE STRATEGY</Pill>
            <h2 className="fade">
              Three engines,
              <br />
              one neutral strategy
            </h2>
          </div>
          <div className="right-col">
            <p className="muted">Three market-neutral engines trade RWA perp markets and capture the spread.</p>
            <span className="live-pill"><i /> LIVE <em>|</em> UPDATES {feed ? ago(feed.updatedAt).toUpperCase() : "…"}</span>
          </div>
        </div>
        <div className="engine-grid">
          <div className="engine-card">
            {[
              ["ENGINE 01", "Funding Arbitrage", <FundingBanner key="1" />, "LONG/SHORT ACROSS HYPERLIQUID & LIGHTER, CAPTURE THE FUNDING SPREAD"],
              ["ENGINE 02", "Cross-Venue Spread", <SpreadBanner key="2" />, "SAME RWA, TWO VENUES, PRICE GAP CAPTURED MARKET-NEUTRAL"],
              ["ENGINE 03", "Rewards", <RewardsBanner key="3" />, "REWARDS EARNED BY THE VAULT → SHARED WITH DEPOSITORS"],
            ].map(([k, t, art, cap]) => (
              <div className="engine" key={k as string}>
                <Pill>{k}</Pill>
                <h3>{t}</h3>
                {art}
                <p className="caps left">{cap}</p>
              </div>
            ))}
          </div>
          <div className="flow" aria-hidden="true">
            <svg viewBox="0 0 120 600" preserveAspectRatio="none"><path d="M0 120 H40 Q60 120 60 140 V280 M0 300 H120 M0 480 H40 Q60 480 60 460 V320" fill="none" stroke="var(--line-strong)" strokeWidth="1.5" /></svg>
          </div>
          <div className="center-col">
            <span className="pill outline">PRICE RISK CANCELS</span>
            <DeltaTile />
            <b className="delta-label">Delta Neutral</b>
          </div>
          <div className="net-card">
            <span className="pill glass">NET SPREAD CAPTURED</span>
            <p>Paid into NAV in USDC</p>
            <span className="net">+{headline != null ? headline.toFixed(2) : "—"}%</span>
          </div>
        </div>
        <p className="caps center-text">MARKET-NEUTRAL ACROSS ALL ENGINES · REBALANCED AUTOMATICALLY</p>
      </section>

      <section className="sec" id="live">
        <div className="split-head">
          <div>
            <Pill>LIVE SPREADS</Pill>
            <h2 className="fade">What the strategy sees right now</h2>
          </div>
        </div>
        <Board feed={feed} err={err} limit={10} />
      </section>

      <section className="sec center">
        <Pill>HOW IT WORKS</Pill>
        <h2 className="fade">Deposit once. Earn twice.</h2>
        <p className="muted narrow">Deposit USDC, let the strategy run on its own, and withdraw your yield together with the rewards it collected.</p>
        <div className="numbers" aria-hidden="true">
          <i className="ln" /> <span>1</span> <i className="ln" /> <span>2</span> <i className="ln" /> <span>3</span> <i className="ln" />
        </div>
        <div className="how">
          {[
            ["MINT", "Mint EQS", "Deposit USDC on Elysium, receive vault shares at the current NAV.", <MintArt key="m" />],
            ["HOLD", "Hold & earn twice", "Funding and spread raise the price of every EQS. Rewards land in your wallet each epoch.", <HoldArt key="h" />],
            ["REDEEM", "Redeem anytime", "Burn EQS for USDC at NAV. Leaving never takes back rewards you already earned.", <RedeemArt key="r" />],
          ].map(([k, t, d, art]) => (
            <div className="how-card" key={k as string}>
              <div className="how-copy">
                <Pill>{k}</Pill>
                <h3>{t}</h3>
                <p className="muted">{d}</p>
              </div>
              <div className="art-box tall">{art}</div>
            </div>
          ))}
        </div>
      </section>

      <section className="sec center">
        <Pill>POWERED BY</Pill>
        <h2 className="fade">Built on leading perpetual DEXs</h2>
        <p className="muted narrow wide">Every trade is delta-neutral, on perp exchanges that list real-world assets, while the vault collects their reward points.</p>
        <div className="venues">
          {[
            ["HL", "Hyperliquid", "HIP-3 stock, commodity and FX perps"],
            ["LT", "Lighter", "Zero-fee perp DEX, RWA markets"],
            ["EL", "Elysium", "Home of the vault and your USDC"],
          ].map(([m, n, d]) => (
            <div className="venue-card" key={n}>
              <span className="venue-mark">{m}</span>
              <div>
                <b>{n}</b>
                <span className="muted">{d}</span>
              </div>
            </div>
          ))}
        </div>
        <div className="marquee" aria-hidden="true">
          <div>
            {["Hyperliquid", "Lighter", "trade.xyz", "Elysium", "Kinetiq", "Extended", "Nado", "Hyperliquid", "Lighter", "trade.xyz", "Elysium", "Kinetiq", "Extended", "Nado"].map((n, i) => (
              <span key={i}>{n}</span>
            ))}
          </div>
        </div>
      </section>

      <section className="proof" id="proof">
        <div className="proof-inner">
          <div className="proof-copy">
            <span className="pill">ON-CHAIN VERIFIED</span>
            <h2>Transparency</h2>
            <p>Every deposit, redemption and value report is an on-chain event anyone can check. The strategy can move the vault's value by at most 1% an hour, and changing where capital goes takes two days.</p>
            {VAULT ? (
              <a className="btn glass arrow" href={explorerAddress(VAULT)} target="_blank" rel="noreferrer">
                VAULT CONTRACT → ELYSIUM EXPLORER <span className="circle"><ArrowRight size={14} /></span>
              </a>
            ) : (
              <span className="btn glass">VAULT CONTRACT · DEPLOYING SOON</span>
            )}
          </div>
          <div className="nav-card">
            <span className="caps left">NAV PER SHARE</span>
            <span className="nav-big">{vault ? `${units(vault.price, vault.decimals, 4)}` : "1.0000"}<small>USDC</small></span>
            <Sparkline points={history} />
            <span className="fine">{vault?.lastReport ? `Last update ${ago(vault.lastReport * 1000)}` : "Updates with every value report"}</span>
          </div>
        </div>
      </section>
    </>
  );
}

function DeltaMini() {
  return (
    <svg viewBox="0 0 32 32" width="30" height="30" aria-hidden="true">
      <circle cx="16" cy="16" r="10" fill="#04181C" />
      <path d="M16 6 A10 10 0 0 1 16 26 Z" fill="#34B7DD" />
      <path d="M3 16 H29" stroke="#2D7388" strokeWidth="1.5" />
    </svg>
  );
}

function AppPage({ vault, wallet, account, connectWallet, feed, err }: { vault: VaultState | null; wallet: Wallet | null; account: string; connectWallet: () => void; feed: Feed | null; err: string }) {
  const [tab, setTab] = useState<"deposit" | "redeem">("deposit");
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState("");
  const [msg, setMsg] = useState("");
  const [error, setError] = useState("");
  const [pos, setPos] = useState<{ shares: bigint; value: bigint; usdc: bigint } | null>(null);
  const d = vault?.decimals ?? 6;
  useEffect(() => {
    if (!account || !vaultLive()) return setPos(null);
    position(account).then(setPos).catch(() => {});
  }, [account, busy, vault?.totalAssets]);
  const sharesFor = (usdcAmount: bigint) => (vault && vault.price > 0n ? (usdcAmount * 10n ** BigInt(d)) / vault.price : 0n);
  async function submit() {
    setError("");
    setMsg("");
    if (!wallet || !account) return connectWallet();
    try {
      const amt = parse(value, d);
      await ensureElysium(wallet);
      if (tab === "deposit") {
        await deposit(wallet, account, amt, setBusy);
        setMsg("Deposited. Your EQS is in your wallet.");
      } else {
        const shares = sharesFor(amt);
        const queue = vault ? amt > vault.instant : false;
        setBusy("Confirm in your wallet");
        await redeem(wallet, account, pos && shares > pos.shares ? pos.shares : shares, queue);
        setMsg(queue ? "You're in the queue. USDC arrives as the strategy returns capital." : "Redeemed. USDC is in your wallet.");
      }
      setValue("");
    } catch (e: any) {
      setError(walletError(e));
    } finally {
      setBusy("");
    }
  }
  const amtOk = (() => {
    try {
      return parse(value || "0", d);
    } catch {
      return 0n;
    }
  })();
  return (
    <section className="sec app">
      <div className="app-grid">
        <div className="panel">
          <div className="tabs">
            <button className={tab === "deposit" ? "on" : ""} onClick={() => setTab("deposit")}>Deposit</button>
            <button className={tab === "redeem" ? "on" : ""} onClick={() => setTab("redeem")}>Redeem</button>
          </div>
          <label htmlFor="amt">{tab === "deposit" ? "USDC to deposit" : "USDC to redeem"}</label>
          <div className="amount">
            <input id="amt" inputMode="decimal" placeholder="0.00" value={value} onChange={(e) => setValue(e.target.value)} />
            <span>USDC</span>
          </div>
          {pos && (
            <p className="fine">
              {tab === "deposit" ? (
                <>Wallet: {units(pos.usdc, d)} USDC</>
              ) : (
                <>
                  Your position: {units(pos.value, d)} USDC ·{" "}
                  <button className="link" onClick={() => setValue((Number(pos.value) / 10 ** d).toFixed(2))}>Max</button>
                </>
              )}
            </p>
          )}
          {vault && amtOk > 0n && (
            <p className="fine">
              {tab === "deposit" ? `You get about ${units(sharesFor(amtOk), d)} EQS.` : amtOk > vault.instant ? "More than the cash buffer, so this joins the redemption queue." : "Paid instantly from the cash buffer."}
            </p>
          )}
          <button className="btn dark wide" disabled={!!busy || !vaultLive() || vault?.paused} onClick={() => void submit()}>
            {busy ? (<><LoaderCircle className="spin" size={16} /> {busy}</>) : !account ? "Connect wallet" : tab === "deposit" ? "Deposit USDC" : "Redeem"}
          </button>
          {!vaultLive() && <p className="fine">The vault isn't deployed on Elysium yet. Deposits open at launch.</p>}
          {vault?.paused && <p className="fine">Deposits are paused. Redemptions still work.</p>}
          {msg && <p className="ok" role="status"><Check size={14} /> {msg}</p>}
          {error && <p className="err" role="alert">{error}</p>}
          <p className="fine">Minimum deposit 10 USDC. No fees.</p>
        </div>
        <div className="side-col">
          <div className="panel stats">
            {[
              ["NAV PER SHARE", vault ? units(vault.price, d, 4) : "—"],
              ["APY, 7 DAYS", vault?.apy7d != null ? `${vault.apy7d.toFixed(2)}%` : "—"],
              ["TVL", vault ? `$${units(vault.totalAssets, d, 0)}` : "—"],
              ["INSTANT LIQUIDITY", vault ? `$${units(vault.instant, d, 0)}` : "—"],
              ["DEPOSIT CAP", vault ? `$${units(vault.cap, d, 0)}` : "—"],
              ["REDEMPTION QUEUE", vault ? `${vault.queue} waiting` : "—"],
            ].map(([k, v]) => (
              <div key={k}>
                <span className="caps left">{k}</span>
                <b>{v}</b>
              </div>
            ))}
          </div>
          <Board feed={feed} err={err} limit={6} />
        </div>
      </div>
    </section>
  );
}

export default function App() {
  const [route, setRoute] = useState(location.hash.replace(/^#\/?/, ""));
  const [available, setAvailable] = useState(wallets());
  const [wallet, setWallet] = useState<Wallet | null>(null);
  const [account, setAccount] = useState("");
  const [modal, setModal] = useState(false);
  const [error, setError] = useState("");
  const { feed, err } = useFeed();
  const { state: vault, history } = useVault();
  useEffect(() => {
    const fn = () => {
      setRoute(location.hash.replace(/^#\/?/, ""));
      window.scrollTo({ top: 0 });
    };
    window.addEventListener("hashchange", fn);
    const stop = watchWallets(() => setAvailable(wallets()));
    return () => {
      window.removeEventListener("hashchange", fn);
      stop();
    };
  }, []);
  async function pick(w: Wallet) {
    try {
      const a = await connect(w);
      setWallet(w);
      setAccount(a.address);
      setModal(false);
    } catch (e: any) {
      setError(walletError(e));
    }
  }
  const isApp = route === "app";
  return (
    <>
      {isApp && (
        <header className="app-top">
          <a href="#/" aria-label="Equinox home"><Wordmark /></a>
          <button className="btn dark sm" onClick={() => (account ? (setAccount(""), setWallet(null)) : setModal(true))}>
            <WalletIcon size={15} /> {account ? short(account) : "CONNECT"}
          </button>
        </header>
      )}
      {error && (
        <div className="notice" role="alert">
          {error}
          <button aria-label="Dismiss" onClick={() => setError("")}><X size={15} /></button>
        </div>
      )}
      <main>{isApp ? <AppPage vault={vault} wallet={wallet} account={account} connectWallet={() => setModal(true)} feed={feed} err={err} /> : <Home feed={feed} err={err} vault={vault} history={history} />}</main>
      <footer className="foot">
        <div className="foot-left">
          <a href="https://x.com" target="_blank" rel="noreferrer" aria-label="X">𝕏</a>
        </div>
        <div className="foot-right">
          <span>Perps carry risk. Venues can fail and gaps can close against you.</span>
          <span>© 2026 EQUINOX</span>
        </div>
      </footer>
      {modal && (
        <div className="backdrop" onClick={() => setModal(false)}>
          <div className="modal" role="dialog" aria-modal="true" aria-label="Connect wallet" onClick={(e) => e.stopPropagation()}>
            <button className="close" aria-label="Close" onClick={() => setModal(false)}><X size={18} /></button>
            <Wordmark />
            <h3>Connect a wallet</h3>
            <p className="muted">It switches to Elysium for you. Connecting moves no funds.</p>
            {available.map((w) => (
              <button key={w.id} className="wallet" onClick={() => void pick(w)}>
                <img src={w.icon} alt="" /> {w.name} <ArrowRight size={15} />
              </button>
            ))}
            {!available.length && <p className="muted">No wallet found in this browser. Install Rabby or MetaMask.</p>}
          </div>
        </div>
      )}
    </>
  );
}
