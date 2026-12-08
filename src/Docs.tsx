// How Equinox works on Elysium, in one page. The desk's numbers mirror the bot's defaults in
// bot/equinox_bot/config.py (tests/bot-defaults.test.ts), the split comes from config/treasury.json and the routes
// from config/elysium.json, so the docs say what the code does. The worked example is labelled illustrative.
import { useEffect, type ReactNode } from "react";
import ed from "../config/elysium.json";
import treasury from "../config/treasury.json";
import { BOT } from "./bot-defaults.js";
import { FAQ, type Ely } from "./App.js";

const SYMBOL = ed.token.symbol;
const SPLIT = treasury.profitSplit;
const roundTripBps = 2 * (BOT.hlTakerBps + BOT.lighterTakerBps + 2 * BOT.spreadBps);
// Worked example (illustrative): one pair, $10,000 a leg, a 20% a year funding gap.
const EX = { leg: 10_000, gap: 20 };
const exDaily = (EX.leg * EX.gap) / 100 / 365;
const exCost = (EX.leg * roundTripBps) / 10_000;
const usd = (n: number, d = 2) => `$${n.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d })}`;
const hrs = (s: number) => (s >= 86400 ? `${s / 86400} day${s === 86400 ? "" : "s"}` : `${s / 3600} hour${s === 3600 ? "" : "s"}`);

const SECTIONS: [string, string, string][] = [
  ["overview", "Overview", "The short version."],
  ["flow", "How it works", "Seven steps, end to end."],
  ["contracts", "Contracts", "Two contracts on Elysium."],
  ["bridge", "Bridging", "Relay, both ways."],
  ["arb", "How it earns", "How the desk earns."],
  ["rules", "Desk rules", "The desk's rules."],
  ["profit", "Burns", "What burns, and when."],
  ["trust", "Trust model", "Who holds what."],
  ["safety", "Safety rails", "Caps, dry runs and the ledger."],
  ["risks", "Risks", "The risks."],
  ["faq", "Questions", "Questions."],
];
const title = (id: string) => SECTIONS.find((s) => s[0] === id)![2];

function Sec({ id, children }: { id: string; children: ReactNode }) {
  return <section id={`doc-${id}`} className="doc-sec reveal"><h2>{title(id)}</h2>{children}</section>;
}

export default function Docs({ section, ely }: { section: string | null; ely: Ely | null }) {
  useEffect(() => {
    if (section) document.getElementById(`doc-${section}`)?.scrollIntoView({ block: "start" });
    else window.scrollTo(0, 0);
  }, [section]);
  const jump = (id: string) => (e: React.MouseEvent) => {
    e.preventDefault();
    history.replaceState(null, "", `#/docs?s=${id}`);
    document.getElementById(`doc-${id}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
  };
  const v = ely?.vault, en = ely?.engine;
  const addr = (a?: string) => (a ? <a className="ext" href={`${ed.chain.explorer}/address/${a}`} target="_blank" rel="noreferrer"><code>{a}</code></a> : <span className="muted">deploys before launch</span>);
  return (
    <div className="docs">
      <nav className="doc-toc" aria-label="Docs sections">
        <span className="eyebrow">Documentation</span>
        {SECTIONS.map(([id, label]) => <a key={id} href={`#/docs?s=${id}`} onClick={jump(id)} className={section === id ? "on" : ""}>{label}</a>)}
      </nav>
      <article className="doc-body">
        <span className="eyebrow">The Elysium edition</span>
        <h1 className="doc-h1">How Equinox works.</h1>
        <p className="doc-lede">Every ${SYMBOL} trade on Montra pays a creator fee. Those fees fund a market-neutral desk on Hyperliquid and Lighter. {SPLIT.buybackBurnPct}% of the desk's profit comes back to Elysium and burns ${SYMBOL}. {SPLIT.compoundPct}% stays on the desk.</p>

        <Sec id="overview">
          <div className="doc-cards">
            <div><b>100%</b><span>of creator fees fund the desk.</span></div>
            <div><b>{SPLIT.buybackBurnPct}%</b><span>of profit buys and burns ${SYMBOL}.</span></div>
            <div><b>{SPLIT.compoundPct}%</b><span>of profit stays on the desk.</span></div>
          </div>
          <p>The desk doesn't bet on price. It holds every position twice: long on one venue, short on the other, same size. When the price moves, one side gains what the other loses. The funding payments are what's left.</p>
          <p className="fine">This is the Elysium edition. The original pump.fun edition (Solana) is the code's <code>main</code> branch; this one is the <code>elysium</code> branch.</p>
        </Sec>

        <Sec id="flow">
          <ol className="doc-steps">
            <li><b>Trade.</b> Every ${SYMBOL} trade on Montra pays a creator fee in native HYPE. Montra pays it to the fee vault, set as the only recipient when ${SYMBOL} launched.</li>
            <li><b>Claim.</b> Anyone can call <code>claim()</code>. The bot does it every hour. The fees sit in the vault as the desk balance.</li>
            <li><b>Release.</b> The operator releases up to the per-run cap, at most once per cooldown, to the bridge wallet. The vault can't pay anyone else.</li>
            <li><b>Bridge.</b> Relay swaps the HYPE into USDC on Hyperliquid for Desk A, and into USDC on Arbitrum, straight to Lighter's deposit address, for Desk B. Each bridge is booked as desk capital once Relay fills it.</li>
            <li><b>Earn.</b> The desk shorts the venue paying more funding and longs the other. Funding pays every hour.</li>
            <li><b>Return.</b> When profit reaches {usd(BOT.distributeMin, 0)}, the operator sends the {SPLIT.buybackBurnPct}% share home through Relay: USDC on Hyperliquid to HYPE on Elysium. The other {SPLIT.compoundPct}% becomes capital.</li>
            <li><b>Burn.</b> The HYPE goes into the burn engine. The engine buys ${SYMBOL} in its Montra pool and sends it to <code>0x…dEaD</code>.</li>
          </ol>
        </Sec>

        <Sec id="contracts">
          <div className="table-wrap"><table className="doc-table">
            <tbody>
              <tr><th>Fee vault</th><td>{addr(ely?.contracts.vault)}<p>Montra's fee recipient for ${SYMBOL}, forced at launch. Holds claimed fees. Releases only to the bridge wallet{v ? `, at most ${v.maxReleasePerRun} HYPE per run, once per ${hrs(v.releaseCooldownS)}` : ", under a per-run cap and a cooldown"}. If nothing is released for {v ? hrs(v.staleAfterS) : "a week"}, anyone can route the balance to the burn engine.</p></td></tr>
              <tr><th>Burn engine</th><td>{addr(ely?.contracts.engine)}<p>Accepts HYPE from anyone. Can only buy ${SYMBOL} in its Montra Uniswap v4 pool and send it to the dead address. The operator burns with a minimum out{en ? `, at most ${en.maxPerRun} HYPE per run, once per ${hrs(en.cooldownS)}` : ", a per-run cap and a cooldown"}. If the operator is silent for {en ? hrs(en.staleAfterS) : "a day"}, anyone can run a burn of a tenth of the cap. No withdraw, no sweep, no upgrade.</p></td></tr>
              <tr><th>${SYMBOL}</th><td>{ely?.token.address ? <a className="ext" href={ely.token.montraUrl!} target="_blank" rel="noreferrer"><code>{ely.token.address}</code></a> : <span className="muted">launches through the vault on Montra</span>}<p>A Montra coin quoted in HYPE. The vault and the engine are bound to it once, at launch, and to nothing else.</p></td></tr>
            </tbody>
          </table></div>
          <p className="fine">Both contracts are in <code>contracts/src</code>, tested against live Elysium (the real Montra factory, hook and Uniswap v4 PoolManager) in <code>contracts/test</code>. Unaudited.</p>
        </Sec>

        <Sec id="bridge">
          <p>Elysium has no native route to Hyperliquid or Lighter, so both directions go through <a className="ext" href="https://relay.link" target="_blank" rel="noreferrer">Relay</a>.</p>
          <div className="table-wrap"><table className="doc-table">
            <thead><tr><th>Leg</th><th>From</th><th>To</th><th>Share</th></tr></thead>
            <tbody>
              {ed.routes.map((r) => <tr key={r.desk}><td><b>{r.desk === "desk-hl" ? "Desk A" : "Desk B"}</b></td><td>HYPE on Elysium</td><td>{r.leg === "hyperliquid" ? "USDC on Hyperliquid (perps)" : "USDC on Arbitrum, to Lighter's deposit address"}</td><td>{r.share}%</td></tr>)}
              <tr><td><b>Profit home</b></td><td>USDC on Hyperliquid</td><td>HYPE on Elysium, to the bridge wallet, then the burn engine</td><td>{SPLIT.buybackBurnPct}% of profit</td></tr>
            </tbody>
          </table></div>
          <p>Every Relay quote is checked before anything is signed: the chains and currencies, the exact amount, the sender and recipient, a price-impact limit, a single deposit transaction to one of Relay's known contracts, and the exact value. A quote that differs in any way is refused.</p>
        </Sec>

        <Sec id="arb">
          <p>Perps never expire. To keep their price near the real one, one side pays the other every hour. That payment is funding. Above the real price, longs pay shorts. Below it, shorts pay longs.</p>
          <p>The same market can pay different funding on different venues. Say gold pays 25% a year on one and 5% on the other. The desk shorts the 25% side and longs the 5% side, at the same size. Price moves cancel. The desk keeps the 20% gap.</p>
          <div className="doc-example">
            <span className="eyebrow">Example · illustrative, not a result</span>
            <dl>
              <div><dt>Size</dt><dd>{usd(EX.leg, 0)} a leg</dd></div>
              <div><dt>Funding gap</dt><dd>{EX.gap}% a year</dd></div>
              <div><dt>Earned a day</dt><dd>{usd(exDaily)}</dd></div>
              <div><dt>Cost in and out</dt><dd>{usd(exCost)}</dd></div>
              <div><dt>Paid back in</dt><dd>~{Math.ceil(exCost / exDaily)} days</dd></div>
            </dl>
            <p className="fine">The desk only opens a pair that pays back its costs within {BOT.holdDays} days. Gaps change by the hour.</p>
          </div>
        </Sec>

        <Sec id="rules">
          <p>The desk runs every {BOT.loopSeconds} seconds, on these rules.</p>
          <div className="table-wrap"><table className="doc-table">
            <tbody>
              <tr><th>Opens</th><td>At a funding gap of {BOT.minGap}% a year or more, both now and averaged over about {BOT.smoothHours} hours, if the trade pays back its costs within {BOT.holdDays} days. A market needs {BOT.minHistoryMinutes} minutes of funding history first.</td></tr>
              <tr><th>Closes</th><td>When the average gap drops below {BOT.exitGap}% a year and stays there for {BOT.exitConfirmMinutes / 60} hours.</td></tr>
              <tr><th>Pairs</th><td>Up to {BOT.maxPairs} at once.</td></tr>
              <tr><th>Size</th><td>Up to {usd(BOT.maxPairUsd, 0)} a leg. Never more than {BOT.maxOiShare}% of the smaller venue's open interest.</td></tr>
              <tr><th>Markets</th><td>{usd(BOT.minLiquidity, 0)} or more of open interest on both venues.</td></tr>
              <tr><th>Leverage</th><td>{BOT.leverage}x a leg. Uses at most {BOT.utilization}% of it.</td></tr>
              <tr><th>Hedge</th><td>Trims a pair whose legs drift {BOT.drift}% apart. Halves a pair within {BOT.liqBuffer}% of liquidation, or closes it when halving can't move the liquidation price.</td></tr>
              <tr><th>Failed leg</th><td>If the second leg fills less, the first is trimmed to match. If it doesn't fill, the first closes.</td></tr>
              <tr><th>Kill switch</th><td>One file or one setting closes every position, retries until both venues are flat, and stops the desk.</td></tr>
            </tbody>
          </table></div>
        </Sec>

        <Sec id="profit">
          <p><b>Capital</b> is everything put on the desks: fees bridged over, plus profit kept. <b>Profit</b> is equity above capital.</p>
          <ul className="doc-list">
            <li>At {usd(BOT.distributeMin, 0)} of profit, a distribution is due.</li>
            <li>{SPLIT.buybackBurnPct}% goes home through Relay and into the burn engine, which buys ${SYMBOL} on Montra and burns it. The burn is on Elysium, in the open.</li>
            <li>{SPLIT.compoundPct}% stays on the desks as capital.</li>
            <li>No profit, no distribution. Burns only come from profit, or from the vault's fallback if the operator goes silent.</li>
          </ul>
        </Sec>

        <Sec id="trust">
          <div className="table-wrap"><table className="doc-table">
            <thead><tr><th>Key</th><th>Lives on</th><th>Can</th></tr></thead>
            <tbody>
              <tr><td><b>Operator</b></td><td>Desk server</td><td>Claim, release to the bridge wallet (capped), burn (capped, min-out). <b>Can't withdraw</b> from the vault or the engine.</td></tr>
              <tr><td><b>Bridge wallet</b></td><td>Desk server</td><td>Send released HYPE through Relay; fund the engine with returned HYPE. Holds funds only in transit.</td></tr>
              <tr><td><b>Hyperliquid agent key</b></td><td>Desk server</td><td>Trade Desk A. <b>Can't withdraw.</b></td></tr>
              <tr><td><b>Lighter API key</b></td><td>Desk server</td><td>Trade Desk B. Withdraws only to its own address.</td></tr>
              <tr><td><b>Desk main keys</b></td><td>Offline</td><td>Move funds off the desks: the profit return and rebalancing only.</td></tr>
              <tr><td><b>Contract owner</b></td><td>Offline</td><td>Name the operator and the bridge wallet. Nothing else.</td></tr>
            </tbody>
          </table></div>
          <p><b>What's custodial.</b> From the moment fees are released until profit comes home, they're held by the operator: in the bridge wallet briefly, then on Hyperliquid and Lighter. Elysium can't reach HyperCore or Lighter on chain, so no contract can hold or verify those positions. The vault bounds how fast the desk can be fed, the trading keys can't withdraw, and every account is public.</p>
        </Sec>

        <Sec id="safety">
          <ul className="doc-list">
            <li><b>Dry run by default.</b> Nothing moves unless <code>LIVE=true</code> and every check passes: keys present and matching the on-chain roles, Relay's API key, chain 99901, ${SYMBOL} bound, the desk in live mode. Otherwise every step is still planned, quoted and simulated, and logged as a dry run.</li>
            <li><b>Caps.</b> Per-run and per-day limits on releases, bridges, returns and burns, on top of the contracts' own caps.</li>
            <li><b>One transfer in flight.</b> While a Relay transfer is pending, nothing else moves. An unknown outcome stops everything until the operator checks it by hand.</li>
            <li><b>The ledger.</b> Every step is a row with its transaction hash and Relay request. The live rows are public, on this site.</li>
          </ul>
        </Sec>

        <Sec id="risks">
          <ul className="doc-list">
            <li><b>Gaps move.</b> A funding gap can shrink or flip after entry. The exit rule limits it. It can still cost money.</li>
            <li><b>Venues fail.</b> An exchange can halt, mis-price a market or change its rules. So can a bridge.</li>
            <li><b>Custody.</b> The desk side is held by the operator, as above.</li>
            <li><b>Legs slip.</b> In a fast market, one leg can fill before the other.</li>
            <li><b>No profit, no burn.</b> Burns depend on the desk making money. It may not.</li>
            <li>${SYMBOL} is a memecoin, not an investment. Nothing here promises returns. The code is unaudited.</li>
          </ul>
        </Sec>

        <Sec id="faq">
          {FAQ.map(([q, a]) => <details key={q}><summary>{q}<span aria-hidden="true" /></summary><p>{a}</p></details>)}
        </Sec>
        <div className="doc-cta"><a className="btn" href="#/">Back to the desk</a><a className="btn ghost" href="#wallets">See every wallet</a></div>
      </article>
    </div>
  );
}
