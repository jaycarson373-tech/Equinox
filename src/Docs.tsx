// How Equinox works, in one page. The desk's numbers mirror the bot's defaults in bot/equinox_bot/config.py,
// and the split comes from config/treasury.json, so the docs say what the code does.
import { useEffect, type ReactNode } from "react";
import cfg from "../config/treasury.json";
import { BOT } from "./bot-defaults.js";

const SYMBOL = cfg.token.symbol;
const SPLIT = cfg.profitSplit;
const ROUTE = cfg.wallets.filter((w) => (w as { routeShare?: number }).routeShare).map((w) => ({ label: w.label, chain: w.chain, share: (w as { routeShare?: number }).routeShare! }));

const roundTripBps = 2 * (BOT.hlTakerBps + BOT.lighterTakerBps + 2 * BOT.spreadBps);

// Worked example (illustrative): one pair, $10,000 a leg, a 20% a year funding gap.
const EX = { leg: 10_000, gap: 20 };
const exDaily = (EX.leg * EX.gap) / 100 / 365;
const exCost = (EX.leg * roundTripBps) / 10_000;
const usd = (n: number, d = 2) => `$${n.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d })}`;

// [id, contents label, section title]
const SECTIONS: [string, string, string][] = [
  ["overview", "Overview", "The short version."],
  ["flow", "How it works", "Five steps."],
  ["fees", "Fees", "Where fees go first."],
  ["arb", "How it earns", "How the desk earns."],
  ["rules", "Rules", "Know the rules."],
  ["profit", "Burns", "Know what burns."],
  ["wallets", "Wallets and keys", "Who holds what."],
  ["numbers", "The numbers", "Read the numbers."],
  ["venues", "Venues", "Where it trades."],
  ["risks", "Risks", "Know the risks."],
  ["faq", "Questions", "Questions."],
];
const title = (id: string) => SECTIONS.find((s) => s[0] === id)![2];

function Sec({ id, children }: { id: string; children: ReactNode }) {
  return <section id={`doc-${id}`} className="doc-sec"><h2>{title(id)}</h2>{children}</section>;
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
        <span className="caps left">Documentation</span>
        {SECTIONS.map(([id, label]) => <a key={id} href={`#/docs?s=${id}`} onClick={jump(id)} className={section === id ? "on" : ""}>{label}</a>)}
      </nav>
      <article className="doc-body">
        <span className="pill">DOCUMENTATION</span>
        <h1 className="doc-h1">How Equinox works.</h1>
        <p className="doc-lede">Every ${SYMBOL} trade pays a creator fee. Those fees fund a market-neutral desk on Hyperliquid and Lighter. {SPLIT.buybackBurnPct}% of the desk's profit buys and burns ${SYMBOL}. {SPLIT.compoundPct}% stays on the desk.</p>

        <Sec id="overview">
          <div className="doc-cards three">
            <div className="doc-card"><b>100%</b><span>of creator fees fund the desk.</span></div>
            <div className="doc-card"><b>{SPLIT.buybackBurnPct}%</b><span>of profit buys and burns ${SYMBOL}.</span></div>
            <div className="doc-card"><b>{SPLIT.compoundPct}%</b><span>of profit stays on the desk.</span></div>
          </div>
          <p>The desk doesn't bet on price. It holds every position twice: long on one venue, short on the other, same size. When the price moves, one side gains what the other loses. The funding payments are what's left.</p>
        </Sec>

        <Sec id="flow">
          <ol className="doc-steps">
            <li><b>Trade.</b> Every ${SYMBOL} trade on pump.fun pays a creator fee, in SOL.</li>
            <li><b>Claim.</b> The fee wallet claims the fees. It sends SOL to Hyperliquid and USDC to Lighter, straight from Solana.</li>
            <li><b>Earn.</b> The desk shorts the venue paying more funding and longs the other. Funding pays every hour.</li>
            <li><b>Count.</b> Profit is everything above what went in. At {usd(BOT.distributeMin, 0)} of profit, a distribution is due.</li>
            <li><b>Burn.</b> {SPLIT.buybackBurnPct}% buys ${SYMBOL} on the open market and burns it. {SPLIT.compoundPct}% stays on the desk.</li>
          </ol>
        </Sec>

        <Sec id="fees">
          <p>pump.fun pays ${SYMBOL}'s creator fee to the wallet that launched it: the fee wallet. pump.fun sets the rate. The fee wallet keeps a little SOL for transaction costs and routes the rest.</p>
          <div className="table-wrap"><table className="doc-table">
            <thead><tr><th>Desk</th><th>Venue</th><th>Share</th><th>Arrives as</th></tr></thead>
            <tbody>{ROUTE.map((r) => (
              <tr key={r.label}><td><b>{r.label}</b></td><td>{r.chain === "hyperliquid" ? "Hyperliquid" : "Lighter"}</td><td>{r.share}%</td>
                <td className="muted">{r.chain === "hyperliquid" ? "SOL, through Hyperliquid's Solana deposit address. Sold for USDC on arrival." : "USDC, swapped from SOL on Jupiter. Sent through Lighter's Solana deposit address."}</td></tr>
            ))}</tbody>
          </table></div>
          <p className="fine">Fees move once there's at least 0.5 SOL to send.</p>
        </Sec>

        <Sec id="arb">
          <p>Perps never expire. To keep their price near the real one, one side pays the other every hour. That payment is funding. Above the real price, longs pay shorts. Below it, shorts pay longs.</p>
          <p>The same market can pay different funding on different venues. Say gold pays 25% a year on one and 5% on the other. The desk shorts the 25% side and longs the 5% side, at the same size. Price moves cancel. The desk keeps the 20% gap.</p>
          <div className="doc-example">
            <span className="caps left">Example · illustrative</span>
            <dl>
              <div><dt>Size</dt><dd>{usd(EX.leg, 0)} a leg</dd></div>
              <div><dt>Funding gap</dt><dd>{EX.gap}% a year</dd></div>
              <div><dt>Earned a day</dt><dd>{usd(exDaily)}</dd></div>
              <div><dt>Cost in and out</dt><dd>{usd(exCost)}</dd></div>
              <div><dt>Paid back in</dt><dd>~{Math.ceil(exCost / exDaily)} days</dd></div>
            </dl>
            <p className="fine">The desk only opens a pair that pays back its costs within {BOT.holdDays} days. Gaps change by the hour. Real results differ.</p>
          </div>
          <h3>The second engine.</h3>
          <p>Sometimes one market trades at two prices. On entry, the desk shorts the higher one where it can. When the prices meet, that gap is extra profit.</p>
          <p>The live board on the home page shows what the desk sees: every market on both venues, with its funding gap, price gap and depth.</p>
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
              <tr><th>Failed leg</th><td>If the second leg fills less, the first is trimmed to match. If it doesn't fill, the first closes. The book is never one-sided.</td></tr>
              <tr><th>Kill switch</th><td>One file or one setting closes every position, retries until both venues are flat, and stops the desk.</td></tr>
            </tbody>
          </table></div>
        </Sec>

        <Sec id="profit">
          <p><b>Capital</b> is everything put on the desks: fees sent over, plus profit kept. <b>Profit</b> is equity above capital.</p>
          <ul className="doc-list">
            <li>At {usd(BOT.distributeMin, 0)} of profit, a distribution is due.</li>
            <li>{SPLIT.buybackBurnPct}% goes to the buyback wallet on Solana. It buys ${SYMBOL} on Jupiter and burns it. The supply drops on chain.</li>
            <li>{SPLIT.compoundPct}% stays on the desks as capital. It trades next time.</li>
            <li>No profit, no distribution. Burns only come from profit.</li>
          </ul>
          <p>The bot can't withdraw. Moving profit to the buyback wallet takes the desk's main key, so every distribution is a deliberate step. You'll see it land in the buyback wallet's balance.</p>
        </Sec>

        <Sec id="wallets">
          <p>Every wallet is on the home page, with its live balance. The keys are split so no single key can drain the desks.</p>
          <div className="table-wrap"><table className="doc-table">
            <thead><tr><th>Key</th><th>Lives on</th><th>Can</th></tr></thead>
            <tbody>
              <tr><td><b>Hyperliquid agent key</b></td><td>Desk server</td><td>Trade Desk A. <b>Can't withdraw.</b></td></tr>
              <tr><td><b>Lighter API key</b></td><td>Desk server</td><td>Trade Desk B. Withdraws only to its own address.</td></tr>
              <tr><td><b>Fee wallet key</b></td><td>Site server, hourly job</td><td>Claim fees and send them to the desks' deposit addresses.</td></tr>
              <tr><td><b>Buyback wallet key</b></td><td>Site server, hourly job</td><td>Buy ${SYMBOL} and burn it.</td></tr>
              <tr><td><b>Desk main keys</b></td><td>Offline</td><td>Withdraw from the desks. Used for distributions and rebalancing only.</td></tr>
            </tbody>
          </table></div>
          <p className="fine">No key ever reaches your browser. The pages only read public balances. The two Solana keys are used by the server's hourly jobs alone.</p>
        </Sec>

        <Sec id="numbers">
          <dl className="doc-terms">
            <dt>Fees claimed</dt><dd>All SOL paid into the fee wallet by pump.fun.</dd>
            <dt>Desk equity</dt><dd>What the desks hold right now, live from Hyperliquid and Lighter.</dd>
            <dt>Desk P&amp;L</dt><dd>Equity, plus profit already sent to the burn, minus everything the desks were funded with, routed fees included.</dd>
            <dt>Funding collected</dt><dd>Funding paid to Desk A over 12 months, plus what Desk B's open legs have earned.</dd>
            <dt>${SYMBOL} burned</dt><dd>Supply that no longer exists, read from the mint.</dd>
            <dt>Funding gap / yr</dt><dd>What a pair earns in a year at today's rates, before costs.</dd>
            <dt>Depth</dt><dd>The smaller venue's open interest in that market.</dd>
          </dl>
          <p className="fine">Balances refresh every minute. A wallet reads "setting up" until it's live.</p>
        </Sec>

        <Sec id="venues">
          <div className="doc-cards">
            <div className="doc-card"><b>Desk A · Hyperliquid</b><span>Stock, metal and FX perps. Live.</span></div>
            <div className="doc-card"><b>Desk B · Lighter</b><span>Zero trading fees. Live.</span></div>
            <div className="doc-card later"><b>Desk C · Drift</b><span>Solana perps. Next.</span></div>
            <div className="doc-card later"><b>Desk D · Aster</b><span>More pairs, more gaps. Next.</span></div>
          </div>
          <p>Capital moves between desks as USDC on Arbitrum. Both venues take it, both ways.</p>
        </Sec>

        <Sec id="risks">
          <ul className="doc-list">
            <li><b>Gaps move.</b> A funding gap can shrink or flip after entry. The exit rule limits it. It can still cost money.</li>
            <li><b>Venues fail.</b> An exchange can halt, mis-price a market or change its rules.</li>
            <li><b>Legs slip.</b> In a fast market, one leg can fill before the other.</li>
            <li><b>Leverage cuts.</b> A sharp move can push a leg toward liquidation before it's trimmed.</li>
            <li><b>No profit, no burn.</b> Burns depend on the desk making money. It may not.</li>
            <li>${SYMBOL} is a memecoin, not an investment. Nothing here promises returns. The code is unaudited.</li>
          </ul>
        </Sec>

        <Sec id="faq">
          {[
            ["Does the team take a cut?", `No. All creator fees go to the desks. Profit splits ${SPLIT.buybackBurnPct}% burn, ${SPLIT.compoundPct}% compound. Nothing else.`],
            ["Why market-neutral?", "The desk doesn't need to call direction. It earns funding up or down."],
            ["Why Hyperliquid and Lighter?", "Both list the same stock, metal and FX perps, and their funding often differs. Lighter charges no trading fees."],
            ["How often does it burn?", `Every time profit reaches ${usd(BOT.distributeMin, 0)}. Each burn lowers ${SYMBOL}'s supply on chain and moves the burned counter.`],
            ["Can I check the desks?", "Yes. Every desk address is on the home page. Open it on Hyperliquid or Lighter to see the same positions and equity."],
            ["What happens as the desks grow?", "More pairs, bigger pairs, within the limits above. Drift and Aster add more markets."],
          ].map(([q, a]) => <details key={q}><summary>{q}<span aria-hidden="true">+</span></summary><p>{a}</p></details>)}
        </Sec>
        <div className="doc-cta"><a className="btn dark" href="#/">Back to the desk</a><a className="btn white" href="#live">See live spreads</a></div>
      </article>
    </div>
  );
}
