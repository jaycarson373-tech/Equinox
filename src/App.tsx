import { useEffect, useMemo, useState } from "react";
import { ArrowRight, ArrowUpRight, Wallet as WalletIcon, X, LoaderCircle, Check, ExternalLink } from "lucide-react";
import { wallets, watchWallets, connect, ensureElysium, walletError, type Wallet } from "./wallet.js";
import { vaultState, position, deposit, redeem, vaultLive, type VaultState } from "./vault.js";
import { VAULT, explorerAddress } from "./config.js";

type Opp = {
  market: string; assetClass: string; hlFundingApr: number; lighterFundingApr: number; fundingGapApr: number;
  shortVenue: string; longVenue: string; priceGapBps: number; richVenue: string; liquidityUsd: number;
};
type Feed = { updatedAt: number; summary: { markets: number; classes: Record<string, number>; topFiveGapApr: number }; opportunities: Opp[] };

const usd = (n: number) => (n >= 1e6 ? `$${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `$${(n / 1e3).toFixed(0)}K` : `$${n.toFixed(0)}`);
const units = (v: bigint, d = 6, f = 2) => {
  const s = (Number(v) / 10 ** d).toLocaleString("en-US", { minimumFractionDigits: f, maximumFractionDigits: f });
  return s;
};
const parse = (s: string, d = 6) => {
  if (!/^\d+(\.\d{0,6})?$/.test(s.trim())) throw Error("Enter an amount like 250 or 99.5.");
  const [a, b = ""] = s.trim().split(".");
  return BigInt(a) * 10n ** BigInt(d) + BigInt(b.padEnd(d, "0").slice(0, d));
};
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

export function Mark({ size = 28 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" className="mark">
      <circle cx="16" cy="16" r="13" fill="var(--night-2)" stroke="var(--line-strong)" />
      <path d="M16 3 A13 13 0 0 1 16 29 Z" fill="var(--sun)" />
      <path d="M1 16 H31" stroke="var(--horizon)" strokeWidth="1.5" />
    </svg>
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
        .then((j) => {
          if (!alive) return;
          if (j.error) setErr(j.error);
          else (setFeed(j), setErr(""));
        })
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
  useEffect(() => {
    if (!vaultLive()) return;
    let alive = true;
    const load = () => vaultState().then((s) => alive && setState(s)).catch(() => {});
    load();
    const t = setInterval(load, 30_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, []);
  return state;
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
        <span className="live-dot" /> <span>Live from Hyperliquid and Lighter</span>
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
                <td>
                  <b>{o.market}</b>
                </td>
                <td className="muted">{o.assetClass}</td>
                <td className="num gap">{o.fundingGapApr.toFixed(1)}%</td>
                <td>
                  <span className={`venue ${o.shortVenue === "Lighter" ? "l" : "h"}`}>{o.shortVenue}</span>
                </td>
                <td>
                  <span className={`venue ${o.longVenue === "Lighter" ? "l" : "h"}`}>{o.longVenue}</span>
                </td>
                <td className="num">{o.priceGapBps.toFixed(1)} bp</td>
                <td className="num muted">{usd(o.liquidityUsd)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {feed && <p className="fine">Gaps are gross, before trading costs. Depth is the smaller of the two venues' open interest. Updated {new Date(feed.updatedAt).toLocaleTimeString()}.</p>}
    </div>
  );
}

function Home({ feed, err, vault }: { feed: Feed | null; err: string; vault: VaultState | null }) {
  const best = feed?.opportunities.find((o) => o.liquidityUsd >= 250_000);
  const c = feed?.summary.classes;
  return (
    <>
      <section className="hero">
        <div className="sky" aria-hidden="true">
          <div className="night">
            {Array.from({ length: 28 }, (_, i) => (
              <i key={i} style={{ left: `${(i * 37) % 100}%`, top: `${(i * 53) % 70}%`, animationDelay: `${(i % 7) * 0.6}s` }} />
            ))}
          </div>
          <div className="day" />
          <div className="sun" />
          <div className="horizon" />
        </div>
        <div className="hero-inner">
          <div className="hero-copy">
            <p className="eyebrow">Market-neutral yield on Elysium</p>
            <h1>
              Long and short,
              <br />
              in perfect balance.
            </h1>
            <p className="lede">Deposit USDC. Equinox trades stock, gold and FX perps on both sides at once, across perp DEXes, and keeps the gaps between them. No price bet. No fees.</p>
            <div className="cta">
              <a className="btn solid" href="#/app">
                Start earning <ArrowRight size={16} />
              </a>
              <a className="btn ghost" href="#engines">
                See the strategy
              </a>
            </div>
          </div>
          <div className="cards">
            <div className="card a">
              <span className="big">{vault?.apy7d != null ? `${vault.apy7d.toFixed(2)}%` : feed ? `${feed.summary.topFiveGapApr.toFixed(1)}%` : "—"}</span>
              <span className="label">{vault?.apy7d != null ? "APY, last 7 days" : "Top-5 funding gap right now"}</span>
            </div>
            <div className="card b">
              <span className="big">{vault ? `$${units(vault.totalAssets, vault.decimals, 0)}` : feed ? String(feed.summary.markets) : "—"}</span>
              <span className="label">{vault ? "Total deposited" : "RWA markets tracked"}</span>
            </div>
          </div>
        </div>
      </section>

      <section className="band">
        <div className="inner">
          <p className="eyebrow">The markets</p>
          <h2>Real-world assets, traded both ways.</h2>
          <div className="classes">
            {[
              ["Equities", "Nvidia, Tesla, Samsung, SK Hynix and more"],
              ["Commodities", "Gold, silver, platinum, oil, gas"],
              ["Indexes", "S&P 500, Nasdaq 100, Korea"],
              ["FX", "Euro and more as venues list them"],
            ].map(([k, v]) => (
              <div key={k} className="class">
                <span className="count">{c ? c[k] ?? 0 : "—"}</span>
                <b>{k}</b>
                <span className="muted">{v}</span>
              </div>
            ))}
          </div>
          <p className="strip">Market-neutral on every market. Equinox never bets on where a price goes.</p>
        </div>
      </section>

      <section className="band" id="engines">
        <div className="inner">
          <p className="eyebrow">Inside the strategy</p>
          <h2>Three engines. One balanced book.</h2>
          <div className="engines">
            <article>
              <span className="eng">Engine 01</span>
              <h3>Funding gap</h3>
              <p>The same market pays different funding on different venues. Equinox shorts where funding is high, longs where it's low, and collects the difference every hour.</p>
              {best && (
                <p className="example">
                  Right now: {best.market} pays {best.fundingGapApr.toFixed(1)}% a year more on {best.shortVenue}.
                </p>
              )}
            </article>
            <article>
              <span className="eng">Engine 02</span>
              <h3>Price gap</h3>
              <p>When one venue trades a market above another, Equinox sells the rich side and buys the cheap side, then closes both when the prices meet again.</p>
            </article>
            <article>
              <span className="eng">Engine 03</span>
              <h3>Rewards</h3>
              <p>The vault earns points and rewards from the venues it trades on. All of them go to depositors, split by share.</p>
            </article>
          </div>
          <div className="balance">
            <div>
              <span className="side long">Long</span>
              <span>+ price move</span>
            </div>
            <span className="eq">=</span>
            <div>
              <span className="side short">Short</span>
              <span>− price move</span>
            </div>
            <span className="eq">→</span>
            <div>
              <b>Net: the gap</b>
              <span>paid into NAV in USDC</span>
            </div>
          </div>
        </div>
      </section>

      <section className="band" id="live">
        <div className="inner">
          <p className="eyebrow">Live spreads</p>
          <h2>What the strategy sees right now.</h2>
          <Board feed={feed} err={err} limit={12} />
        </div>
      </section>

      <section className="band">
        <div className="inner">
          <p className="eyebrow">How it works</p>
          <h2>Deposit once. Earn while it balances.</h2>
          <ol className="steps">
            <li>
              <b>Deposit</b>
              <span>Send USDC on Elysium and get EQS shares at the current NAV.</span>
            </li>
            <li>
              <b>Hold</b>
              <span>Funding and price gaps raise the value of every EQS. Rewards are shared out each epoch.</span>
            </li>
            <li>
              <b>Redeem</b>
              <span>Burn EQS for USDC at NAV, instantly from the cash buffer, or through the queue if it's empty.</span>
            </li>
          </ol>
        </div>
      </section>

      <section className="band">
        <div className="inner">
          <p className="eyebrow">Venues</p>
          <h2>Built on the perp DEXes that list real-world assets.</h2>
          <div className="venues">
            <div>
              <b>Hyperliquid</b>
              <span className="muted">HIP-3 stock, commodity and FX perps</span>
            </div>
            <div>
              <b>Lighter</b>
              <span className="muted">Zero-fee perps, equities and metals</span>
            </div>
            <div>
              <b>Elysium</b>
              <span className="muted">Where the vault and your USDC live</span>
            </div>
          </div>
        </div>
      </section>

      <section className="band" id="proof">
        <div className="inner">
          <p className="eyebrow">Transparency</p>
          <h2>Rules written into the vault.</h2>
          <div className="rules">
            <div>
              <b>No fees</b>
              <span>No deposit, withdrawal or performance fee.</span>
            </div>
            <div>
              <b>10% cash buffer</b>
              <span>Always kept in the vault for instant redemptions.</span>
            </div>
            <div>
              <b>1% per report</b>
              <span>The strategy can move the vault's value by at most 1% an hour.</span>
            </div>
            <div>
              <b>2-day custody delay</b>
              <span>Changing where capital goes takes two days, in public.</span>
            </div>
          </div>
          <div className="nav-box">
            <span className="label">NAV per share</span>
            <span className="big">{vault ? `${units(vault.price, vault.decimals, 4)} USDC` : "—"}</span>
            <span className="muted">
              {VAULT ? (
                <a href={explorerAddress(VAULT)} target="_blank" rel="noreferrer">
                  Vault contract {short(VAULT)} <ExternalLink size={12} />
                </a>
              ) : (
                "The vault opens when it's deployed on Elysium."
              )}
            </span>
          </div>
        </div>
      </section>
    </>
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
    <section className="band app">
      <div className="inner app-grid">
        <div className="panel">
          <div className="tabs">
            <button className={tab === "deposit" ? "on" : ""} onClick={() => setTab("deposit")}>
              Deposit
            </button>
            <button className={tab === "redeem" ? "on" : ""} onClick={() => setTab("redeem")}>
              Redeem
            </button>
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
                  <button className="link" onClick={() => setValue((Number(pos.value) / 10 ** d).toFixed(2))}>
                    Max
                  </button>
                </>
              )}
            </p>
          )}
          {vault && amtOk > 0n && (
            <p className="fine">
              {tab === "deposit" ? `You get about ${units(sharesFor(amtOk), d)} EQS.` : amtOk > vault.instant ? "More than the cash buffer, so this joins the redemption queue." : "Paid instantly from the cash buffer."}
            </p>
          )}
          <button className="btn solid wide" disabled={!!busy || !vaultLive() || vault?.paused} onClick={() => void submit()}>
            {busy ? (
              <>
                <LoaderCircle className="spin" size={16} /> {busy}
              </>
            ) : !account ? (
              "Connect wallet"
            ) : tab === "deposit" ? (
              "Deposit USDC"
            ) : (
              "Redeem"
            )}
          </button>
          {!vaultLive() && <p className="fine">The vault isn't deployed on Elysium yet. Deposits open at launch.</p>}
          {vault?.paused && <p className="fine">Deposits are paused. Redemptions still work.</p>}
          {msg && (
            <p className="ok" role="status">
              <Check size={14} /> {msg}
            </p>
          )}
          {error && (
            <p className="err" role="alert">
              {error}
            </p>
          )}
          <p className="fine">Minimum deposit 10 USDC. No fees.</p>
        </div>
        <div className="side-col">
          <div className="panel stats">
            <div>
              <span className="label">NAV per share</span>
              <b>{vault ? `${units(vault.price, d, 4)}` : "—"}</b>
            </div>
            <div>
              <span className="label">APY, 7 days</span>
              <b>{vault?.apy7d != null ? `${vault.apy7d.toFixed(2)}%` : "—"}</b>
            </div>
            <div>
              <span className="label">Total deposited</span>
              <b>{vault ? `$${units(vault.totalAssets, d, 0)}` : "—"}</b>
            </div>
            <div>
              <span className="label">Cash for instant redemptions</span>
              <b>{vault ? `$${units(vault.instant, d, 0)}` : "—"}</b>
            </div>
            <div>
              <span className="label">Deposit cap</span>
              <b>{vault ? `$${units(vault.cap, d, 0)}` : "—"}</b>
            </div>
            <div>
              <span className="label">Redemption queue</span>
              <b>{vault ? `${vault.queue} waiting` : "—"}</b>
            </div>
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
  const vault = useVault();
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
      <header className="top">
        <a className="brand" href="#/">
          <Mark /> <span>Equinox</span>
        </a>
        <nav>
          <a href="#engines" className={isApp ? "hide-sm" : ""}>
            Strategy
          </a>
          <a href="#live" className={isApp ? "hide-sm" : ""}>
            Live spreads
          </a>
          <a href="#proof" className="hide-sm">
            Transparency
          </a>
        </nav>
        {isApp ? (
          <button className="btn solid sm" onClick={() => (account ? (setAccount(""), setWallet(null)) : setModal(true))}>
            <WalletIcon size={15} /> {account ? short(account) : "Connect"}
          </button>
        ) : (
          <a className="btn solid sm" href="#/app">
            Start earning <ArrowUpRight size={15} />
          </a>
        )}
      </header>
      {error && (
        <div className="notice" role="alert">
          {error}
          <button aria-label="Dismiss" onClick={() => setError("")}>
            <X size={15} />
          </button>
        </div>
      )}
      <main>{isApp ? <AppPage vault={vault} wallet={wallet} account={account} connectWallet={() => setModal(true)} feed={feed} err={err} /> : <Home feed={feed} err={err} vault={vault} />}</main>
      <footer>
        <div className="inner foot">
          <a className="brand" href="#/">
            <Mark size={22} /> <span>Equinox</span>
          </a>
          <span className="muted">Market-neutral yield on Elysium. Perps carry risk: venues can fail and gaps can close against you. Deposit only what you can afford to lose.</span>
        </div>
      </footer>
      {modal && (
        <div className="backdrop" onClick={() => setModal(false)}>
          <div className="modal" role="dialog" aria-modal="true" aria-label="Connect wallet" onClick={(e) => e.stopPropagation()}>
            <button className="close" aria-label="Close" onClick={() => setModal(false)}>
              <X size={18} />
            </button>
            <Mark size={36} />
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
