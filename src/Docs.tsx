// How Equinox works, in one page. The desk's numbers mirror the bot's defaults in bot/equinox_bot/config.py,
// and the split comes from config/treasury.json, so the docs say what the code does.
import { useEffect, type ReactNode } from "react";
import cfg from "../config/treasury.json";

const SYMBOL = cfg.token.symbol;
const SPLIT = cfg.profitSplit;
const ROUTE = cfg.wallets.filter((w) => (w as { routeShare?: number }).routeShare).map((w) => ({ label: w.label, chain: w.chain, share: (w as { routeShare?: number }).routeShare! }));

// bot/equinox_bot/config.py defaults
const BOT = {
  minGap: 15, exitGap: 3, exitConfirm: 3, maxPairs: 5, maxPairUsd: 25_000, minLiquidity: 250_000, maxOiShare: 2,
  leverage: 3, utilization: 60, holdDays: 7, drift: 5, liqBuffer: 15, distributeMin: 50, loopSeconds: 60,
  hlTakerBps: 9, lighterTakerBps: 0, spreadBps: 4,
};
const roundTripBps = 2 * (BOT.hlTakerBps + BOT.lighterTakerBps + 2 * BOT.spreadBps);

// Worked example (illustrative): one pair, $10,000 a leg, a 20% a year funding gap.
const EX = { leg: 10_000, gap: 20 };
const exDaily = (EX.leg * EX.gap) / 100 / 365;
const exCost = (EX.leg * roundTripBps) / 10_000;
const usd = (n: number, d = 2) => `$${n.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d })}`;

const SECTIONS: [string, string][] = [
  ["overview", "Overview"], ["flow", "How it works"], ["fees", "Fees in"], ["arb", "Funding arbitrage"],
  ["rules", "The desk's rules"], ["profit", "Profit and burns"], ["wallets", "Wallets and keys"],
  ["numbers", "Reading the numbers"], ["venues", "Venues"], ["risks", "Risks"], ["faq", "FAQ"],
];

function Sec({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return <section id={`doc-${id}`} className="doc-sec"><h2>{title}</h2>{children}</section>;
}

export default function Docs({ section }: { section: string | null }) {
  useEffect(() => {
    if (section) document.getElementById(`doc-${section}`)?.scrollIntoView({ block: "start" });
    else window.scrollTo(0, 0);
  }, [section]);
  const jump = (id: string) => (e: React.MouseEvent) => {
    e.preventDefault();
    history.replaceState(null, "", `#/docs?s=${id}`);
    document.getElementById(`doc-${id}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
  };
  return (
    <div className="docs">
      <nav className="doc-toc" aria-label="Docs sections">
        <span className="caps left">Docs</span>
        {SECTIONS.map(([id, t]) => <a key={id} href={`#/docs?s=${id}`} onClick={jump(id)} className={section === id ? "on" : ""}>{t}</a>)}
      </nav>
      <article className="doc-body">
        <span className="pill">DOCS</span>
        <h1 className="doc-h1">How Equinox works</h1>
        <p className="doc-lede">${SYMBOL} is a memecoin with a job. Its pump.fun creator fees fund a market-neutral trading desk on Hyperliquid and Lighter. The desk earns the gap in funding rates between the two venues. {SPLIT.buybackBurnPct}% of its profit buys back and burns ${SYMBOL}, and {SPLIT.compoundPct}% stays on the desk to trade bigger.</p>

        <Sec id="overview" title="Overview">
          <div className="doc-cards three">
            <div className="doc-card"><b>100%</b><span>of ${SYMBOL}'s creator fees fund the desks</span></div>
            <div className="doc-card"><b>{SPLIT.buybackBurnPct}%</b><span>of desk profit buys and burns ${SYMBOL}</span></div>
            <div className="doc-card"><b>{SPLIT.compoundPct}%</b><span>of desk profit compounds on the desks</span></div>
          </div>
          <p>The desk never bets on price. Every position is held twice, long on one venue and short on the other, at the same size. If the market moves, one leg gains what the other loses. What's left is the funding payments, which is what the desk is there to collect.</p>
        </Sec>

        <Sec id="flow" title="How it works">
          <ol className="doc-steps">
            <li><b>Trade.</b> Every ${SYMBOL} buy and sell on pump.fun pays a creator fee, in SOL.</li>
            <li><b>Claim and route.</b> The fee wallet claims those fees and sends them to the desks straight from Solana: SOL to Hyperliquid, USDC to Lighter.</li>
            <li><b>Trade the gap.</b> The desk shorts the venue paying more funding and longs the other, at the same size. Funding is paid every hour.</li>
            <li><b>Book profit.</b> Profit is whatever the desks hold above what was put in. Once it reaches {usd(BOT.distributeMin, 0)}, a distribution is due.</li>
            <li><b>Burn and compound.</b> {SPLIT.buybackBurnPct}% goes to the buyback wallet, which buys ${SYMBOL} on the open market and burns it. {SPLIT.compoundPct}% stays on the desks as new capital.</li>
          </ol>
        </Sec>

        <Sec id="fees" title="Fees in">
          <p>pump.fun pays ${SYMBOL}'s creator fee to the fee wallet, because that wallet launched the coin. pump.fun sets the rate, not Equinox. The fee wallet keeps a little SOL for transaction costs and routes the rest:</p>
          <div className="table-wrap"><table className="doc-table">
            <thead><tr><th>Desk</th><th>Venue</th><th>Share of fees</th><th>Arrives as</th></tr></thead>
            <tbody>{ROUTE.map((r) => (
              <tr key={r.label}><td><b>{r.label}</b></td><td>{r.chain === "hyperliquid" ? "Hyperliquid" : "Lighter"}</td><td>{r.share}%</td>
                <td className="muted">{r.chain === "hyperliquid" ? "SOL through Hyperliquid's Solana deposit address, sold for USDC on arrival" : "USDC (swapped from SOL on Jupiter) through Lighter's Solana deposit address"}</td></tr>
            ))}</tbody>
          </table></div>
          <p className="fine">Fees only move when there's at least 0.5 SOL to send, so small amounts don't waste fees on transfers.</p>
        </Sec>

        <Sec id="arb" title="Funding arbitrage, explained">
          <p>Perpetual futures don't expire. To keep their price close to the real one, traders on one side pay the other every hour. That payment is the funding rate. When a perp trades above the real price, longs pay shorts. When it trades below, shorts pay longs.</p>
          <p>The same market often has a different funding rate on different venues. Gold might pay 25% a year on one venue and 5% on another. The desk shorts where funding is high and longs where it's low, at the same size. Price moves cancel out, and the desk earns the 20% gap.</p>
          <div className="doc-example">
            <span className="caps left">Worked example (illustrative)</span>
            <dl>
              <div><dt>Size</dt><dd>{usd(EX.leg, 0)} a leg</dd></div>
              <div><dt>Funding gap</dt><dd>{EX.gap}% a year</dd></div>
              <div><dt>Earned a day</dt><dd>{usd(exDaily)}</dd></div>
              <div><dt>Cost to open and close</dt><dd>{usd(exCost)} ({roundTripBps} bps)</dd></div>
              <div><dt>Pays for itself in</dt><dd>about {Math.ceil(exCost / exDaily)} days</dd></div>
            </dl>
            <p className="fine">The desk only opens a pair if it expects to cover its costs within {BOT.holdDays} days. Gaps move all the time, so real results differ.</p>
          </div>
          <h3>The second engine: cross-venue spread</h3>
          <p>Sometimes the same market is priced a little differently on the two venues. When the desk enters, it shorts the more expensive venue where it can. When the prices meet again, that gap is extra profit on top of funding.</p>
          <p>The live board on the home page shows exactly what the desk sees: every market listed on both venues, its funding gap, its price gap and how deep it is.</p>
        </Sec>

        <Sec id="rules" title="The desk's rules">
          <p>The desk is a bot that runs every {BOT.loopSeconds} seconds. These are its rules:</p>
          <div className="table-wrap"><table className="doc-table">
            <tbody>
              <tr><th>Opens a pair</th><td>When the funding gap is at least {BOT.minGap}% a year and the trade covers its costs within {BOT.holdDays} days</td></tr>
              <tr><th>Closes a pair</th><td>When the gap in its favour drops below {BOT.exitGap}% a year for {BOT.exitConfirm} checks in a row (funding is noisy, so one bad reading isn't enough)</td></tr>
              <tr><th>How many</th><td>Up to {BOT.maxPairs} pairs at once</td></tr>
              <tr><th>How big</th><td>Up to {usd(BOT.maxPairUsd, 0)} a leg, and never more than {BOT.maxOiShare}% of the smaller venue's open interest</td></tr>
              <tr><th>Which markets</th><td>Only markets with at least {usd(BOT.minLiquidity, 0)} of open interest on both venues</td></tr>
              <tr><th>Leverage</th><td>{BOT.leverage}x a leg, using at most {BOT.utilization}% of what that allows</td></tr>
              <tr><th>Keeping it hedged</th><td>Trims a pair if its legs drift more than {BOT.drift}% apart, and cuts a leg that gets within {BOT.liqBuffer}% of liquidation</td></tr>
              <tr><th>If a leg fails</th><td>If the second leg can't be opened, the first is closed straight away, so the book is never left one-sided</td></tr>
              <tr><th>Kill switch</th><td>One file on the server closes every position and stops the bot</td></tr>
            </tbody>
          </table></div>
        </Sec>

        <Sec id="profit" title="Profit and burns">
          <p>The desk keeps a simple ledger. <b>Capital</b> is everything put onto the desks: fees sent over plus profit already compounded. <b>Profit</b> is equity above capital.</p>
          <ul className="doc-list">
            <li>When profit reaches {usd(BOT.distributeMin, 0)}, the bot flags a distribution.</li>
            <li>{SPLIT.buybackBurnPct}% of that profit is withdrawn to the buyback wallet on Solana. It buys ${SYMBOL} on Jupiter and burns every ${SYMBOL} it holds, which lowers the supply on chain.</li>
            <li>{SPLIT.compoundPct}% stays on the desks and becomes capital, so the desk trades bigger next time.</li>
            <li>If the desks are at or below capital, nothing is distributed. Burns only come from profit.</li>
          </ul>
          <p>Withdrawing from a desk takes the main wallet, which the bot doesn't have. So moving profit to the buyback wallet is a deliberate step, and it shows up in the buyback wallet's balance on the site.</p>
        </Sec>

        <Sec id="wallets" title="Wallets and keys">
          <p>Every wallet is listed on the home page with its live balance. Keys are split up so that no single leaked key can drain the desks:</p>
          <div className="table-wrap"><table className="doc-table">
            <thead><tr><th>Key</th><th>Where it lives</th><th>What it can do</th></tr></thead>
            <tbody>
              <tr><td><b>Hyperliquid agent key</b></td><td>Desk server</td><td>Trade Desk A. It <b>can't withdraw.</b></td></tr>
              <tr><td><b>Lighter API key</b></td><td>Desk server</td><td>Trade Desk B. Withdrawals can only go back to its own address.</td></tr>
              <tr><td><b>Fee wallet key</b></td><td>Wherever fees are routed from</td><td>Claim fees and send them to the desks. The script refuses any other wallet's key.</td></tr>
              <tr><td><b>Buyback wallet key</b></td><td>Wherever buybacks are run</td><td>Buy ${SYMBOL} and burn it. The script refuses any other wallet's key.</td></tr>
              <tr><td><b>Desks' main keys</b></td><td>Offline, with the team</td><td>Withdraw from the desks. Used only to move profit to the buyback wallet or rebalance.</td></tr>
            </tbody>
          </table></div>
          <p className="fine">No key is ever on the website. The site only reads public balances.</p>
        </Sec>

        <Sec id="numbers" title="Reading the numbers">
          <dl className="doc-terms">
            <dt>Fees claimed</dt><dd>All the SOL that has flowed into the fee wallet from pump.fun's creator fee.</dd>
            <dt>Desk equity</dt><dd>What the desks are worth right now, read live from Hyperliquid and Lighter.</dd>
            <dt>Desk P&amp;L</dt><dd>Equity minus what the desks were funded with.</dd>
            <dt>Funding collected</dt><dd>Funding paid to Desk A over the last 12 months, from Hyperliquid. Desk B's funding is inside its P&amp;L.</dd>
            <dt>${SYMBOL} burned</dt><dd>How much of the starting supply no longer exists, read from the mint.</dd>
            <dt>Funding gap / yr</dt><dd>On the live board: what a pair would earn in a year at today's rates, before costs.</dd>
            <dt>Depth</dt><dd>The smaller of the two venues' open interest in that market.</dd>
          </dl>
          <p className="fine">Balances refresh every minute. A wallet shows "setting up" until its address is added.</p>
        </Sec>

        <Sec id="venues" title="Venues">
          <div className="doc-cards">
            <div className="doc-card"><b>Desk A · Hyperliquid</b><span>HIP-3 perps on stocks, metals and FX. Live.</span></div>
            <div className="doc-card"><b>Desk B · Lighter</b><span>A zero-fee perp exchange. Live.</span></div>
            <div className="doc-card later"><b>Desk C · Drift</b><span>Solana perps. Coming once the first two desks are running.</span></div>
            <div className="doc-card later"><b>Desk D · Aster</b><span>More pairs and better gaps. Coming.</span></div>
          </div>
          <p>Moving money between desks goes over Arbitrum USDC: Hyperliquid withdraws to Arbitrum, and Lighter accepts Arbitrum USDC, and the other way round.</p>
        </Sec>

        <Sec id="risks" title="Risks">
          <ul className="doc-list">
            <li><b>Gaps close or flip.</b> A funding gap can shrink or reverse after the desk enters. The exit rule limits this, but it can still cost money.</li>
            <li><b>Venue risk.</b> An exchange can halt, fail, mis-price a market or change its rules.</li>
            <li><b>Execution risk.</b> In a fast market, one leg can fill without the other for a moment.</li>
            <li><b>Liquidation risk.</b> Each leg uses leverage. A sharp move on one venue can push a leg toward liquidation before it's trimmed.</li>
            <li><b>No profit, no burn.</b> Burns depend on the desk making money, and there may be none.</li>
            <li>${SYMBOL} is a memecoin, not an investment, and none of this is a promise of returns. The code is unaudited.</li>
          </ul>
        </Sec>

        <Sec id="faq" title="FAQ">
          {[
            ["Does the team take a cut?", `No. All of ${SYMBOL}'s creator fees go to the desks. Profit is split ${SPLIT.buybackBurnPct}% burn, ${SPLIT.compoundPct}% compound, nothing else.`],
            ["Why market-neutral?", "So the desk doesn't need to guess direction. It earns funding whether the market goes up or down."],
            ["Why Hyperliquid and Lighter?", "Both list the same stock, metal and FX perps, and their funding rates often differ. Lighter charges no trading fees, which keeps costs down."],
            ["How often does it burn?", `Whenever desk profit reaches ${usd(BOT.distributeMin, 0)}. Each burn shows up as a drop in ${SYMBOL}'s on-chain supply and in the burned counter on the site.`],
            ["Can I check the desks myself?", "Yes. Every desk address is on the home page. Open it on Hyperliquid or Lighter and you'll see the same positions and equity the site shows."],
            ["What happens when the desks grow?", "They can open more pairs and bigger ones, within the size limits above. Drift and Aster add more markets and more gaps."],
          ].map(([q, a]) => <details key={q}><summary>{q}<span aria-hidden="true">+</span></summary><p>{a}</p></details>)}
        </Sec>
        <div className="doc-cta"><a className="btn dark" href="#/">Back to the live desk</a><a className="btn white" href="#live">See the live spreads</a></div>
      </article>
    </div>
  );
}
