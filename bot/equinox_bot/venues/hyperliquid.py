"""Hyperliquid HIP-3 "xyz" dex (stocks, commodities, FX, indexes), through the official SDK.

Auth: an API ("agent") wallet approved on app.hyperliquid.xyz for your main account. The agent
key can trade but cannot withdraw. The bot gets the agent key and the main account address.

Collateral: xyz is a separate clearinghouse with its own USDC. What the bot can trade with depends on
the account's abstraction mode (info `userAbstraction`):
  - default: only USDC already on the xyz dex counts;
  - DEX abstraction: USDC on the main perp dex is pulled into xyz orders, so it counts too;
  - unified account / portfolio margin: spot USDC is the collateral for every dex.
`margin_usd` counts only that; `equity_usd` (for the profit ledger) counts everything the account holds.

Funding from Solana: $EQX's fees arrive as SOL through the account's Solana deposit address (Hyperliquid's
Unit bridge), so they land on spot as USOL. `sweep_spot` sells USOL for USDC on the USOL/USDC book (an
order, which the agent key can place). Moving USDC between spot and a perp dex is a `sendAsset` (or
`usdClassTransfer`) action: a user-signed transfer that only the account's MAIN wallet can sign, never
an agent key. So with an agent key the bot reports "action needed" (log, alert, status) with the amount,
and the operator moves it with the main wallet (app: Portfolio -> Transfer, Spot -> xyz) or switches the
account to unified mode once, after which no transfer is needed.
"""
from __future__ import annotations

import math
import time

from .base import Fill, Position, TradingClient, VenueError

DEX = "xyz"
SPOT_COIN = "USOL"   # SOL bridged in from Solana by Unit
UNIFIED = ("unifiedAccount", "portfolioMargin")   # spot USDC is collateral for every perp dex


def round_size(sz: float, sz_decimals: int) -> float:
    """Round a base size down to the market's lot (szDecimals)."""
    q = 10 ** sz_decimals
    return math.floor(sz * q + 1e-9) / q


def parse_fill(resp: dict, symbol: str, side: str) -> tuple[float, float, str]:
    """(filled base size, average price, order id) from an /exchange order reply. Raises if rejected."""
    if not isinstance(resp, dict) or resp.get("status") != "ok":
        raise VenueError(f"hyperliquid: order refused: {resp}")
    statuses = resp["response"]["data"]["statuses"]
    st = statuses[0] if statuses else {}
    if "error" in st:
        raise VenueError(f"hyperliquid: {symbol} {side}: {st['error']}")
    f = st.get("filled")
    if not f:
        raise VenueError(f"hyperliquid: {symbol} {side} did not fill: {st}")
    return float(f["totalSz"]), float(f["avgPx"]), str(f.get("oid", ""))


def parse_positions(state: dict) -> list[Position]:
    out = []
    for ap in state.get("assetPositions") or []:
        p = ap.get("position") or {}
        szi = float(p.get("szi") or 0)
        if szi == 0:
            continue
        value = abs(float(p.get("positionValue") or 0))
        liq = p.get("liquidationPx")
        out.append(Position(symbol=p["coin"], side="long" if szi > 0 else "short", size_usd=value,
                            entry=float(p.get("entryPx") or 0), mark=value / abs(szi),
                            upnl=float(p.get("unrealizedPnl") or 0),
                            liquidation=float(liq) if liq else None,
                            isolated=(p.get("leverage") or {}).get("type") == "isolated",
                            # cumFunding counts funding paid, so received is its negative
                            funding_usd=-float((p.get("cumFunding") or {}).get("sinceOpen") or 0)))
    return out


class HyperliquidTrader(TradingClient):
    venue = "Hyperliquid"

    def __init__(self, exchange, account_address: str, leverage: int = 3):
        self.ex = exchange                      # hyperliquid.exchange.Exchange
        self.info = exchange.info
        self.address = account_address
        self.leverage = int(leverage)
        self._lev_set: set[str] = set()
        self._mode: str | None = None
        self._mode_at = 0.0
        self._actions: list[dict] = []

    @classmethod
    def from_keys(cls, agent_key: str, account_address: str, leverage: int = 3) -> "HyperliquidTrader":
        from eth_account import Account
        from hyperliquid.exchange import Exchange
        from hyperliquid.utils.constants import MAINNET_API_URL
        ex = Exchange(Account.from_key(agent_key), MAINNET_API_URL, account_address=account_address,
                      perp_dexs=[DEX])
        return cls(ex, account_address, leverage)

    def _sz_decimals(self, symbol: str) -> int:
        return self.info.asset_to_sz_decimals[self.info.name_to_asset(symbol)]

    def positions(self) -> list[Position]:
        return parse_positions(self.info.user_state(self.address, DEX))

    def equity_usd(self) -> float:
        """Everything the account holds, for the profit ledger: xyz and main perp account values, plus spot
        USDC and USOL still to be swept. Not all of it is margin the bot can use; see margin_usd."""
        xyz = float(self.info.user_state(self.address, DEX)["marginSummary"]["accountValue"])
        main = float(self.info.user_state(self.address)["marginSummary"]["accountValue"])
        return xyz + main + self.spot_value_usd()

    def abstraction(self) -> str:
        """The account's abstraction mode ("default", "dexAbstraction", "unifiedAccount", ...), cached 10 min."""
        if self._mode is None or time.time() - self._mode_at > 600:
            try:
                r = self.info.post("/info", {"type": "userAbstraction", "user": self.address})
                self._mode = r if isinstance(r, str) else "default"
            except Exception:  # noqa: BLE001 - unknown mode: count only what's surely usable
                self._mode = "default"
            self._mode_at = time.time()
        return self._mode

    def margin_usd(self) -> float:
        """USDC the bot can trade with on the xyz dex. Never spot USOL (not collateral until it's sold)."""
        xyz = float(self.info.user_state(self.address, DEX)["marginSummary"]["accountValue"])
        mode = self.abstraction()
        if mode in UNIFIED:
            # one collateral pool; take the larger reading rather than risk adding the same USDC twice
            main = float(self.info.user_state(self.address)["marginSummary"]["accountValue"])
            spot_usdc = self._spot()[0].get("USDC", 0.0)
            return max(xyz + main, spot_usdc)
        if "dex" in mode.lower():
            return xyz + float(self.info.user_state(self.address)["marginSummary"]["accountValue"])
        return xyz

    def action_needed(self) -> list[dict]:
        return list(self._actions)

    def _is_main_wallet(self) -> bool:
        w = getattr(self.ex, "wallet", None)
        return bool(w is not None and str(getattr(w, "address", "")).lower() == self.address.lower())

    def _spot(self) -> tuple[dict[str, float], str | None, float, int]:
        """(spot balances by coin, the USOL/USDC pair name, its mid, USOL's size decimals)."""
        bal = {b["coin"]: float(b.get("total") or 0) for b in (self.info.spot_user_state(self.address) or {}).get("balances", [])}
        meta = self.info.spot_meta()
        tokens = {t["index"]: t for t in meta["tokens"]}
        pair = next((u for u in meta["universe"] if tokens[u["tokens"][0]]["name"] == SPOT_COIN and tokens[u["tokens"][1]]["name"] == "USDC"), None)
        if not pair:
            return bal, None, 0.0, 0
        name = pair["name"]
        mid = float(self.info.all_mids().get(name, 0) or 0)
        return bal, name, mid, int(tokens[pair["tokens"][0]]["szDecimals"])

    def spot_value_usd(self) -> float:
        try:
            bal, _, mid, _ = self._spot()
        except Exception:  # noqa: BLE001 - spot is a bonus to equity; never fail a step on it
            return 0.0
        return bal.get("USDC", 0.0) + bal.get(SPOT_COIN, 0.0) * mid

    def sweep_spot(self, min_usd: float = 10.0, slippage_bps: float = 50.0) -> dict:
        """Sell bridged-in USOL for USDC, then get the USDC where the bot can trade it. Returns what happened;
        `action_needed` lists anything only the main wallet can do."""
        bal, name, mid, dec = self._spot()
        out: dict = {"usol": bal.get(SPOT_COIN, 0.0), "spot_usdc": bal.get("USDC", 0.0)}
        if name and mid > 0 and out["usol"] * mid >= min_usd:
            sz = round_size(out["usol"], dec)
            px = float(f"{mid * (1 - slippage_bps / 10_000):.5g}")
            filled, avg, _ = parse_fill(self.ex.order(name, False, sz, px, {"limit": {"tif": "Ioc"}}), name, "short")
            out.update(sold_usol=filled, avg_px=avg, got_usdc=round(filled * avg, 2))
            out["spot_usdc"] += filled * avg
        mode = self.abstraction()
        out["mode"] = mode
        actions: list[dict] = []
        usdc = math.floor(out["spot_usdc"] * 100) / 100
        main_state = self.info.user_state(self.address)
        main = float(main_state.get("withdrawable") or main_state["marginSummary"]["accountValue"])
        dex_abstraction = "dex" in mode.lower()
        if mode not in UNIFIED:
            # where idle USDC has to go: the main dex is enough with DEX abstraction, else the xyz dex itself
            target = "" if dex_abstraction else DEX
            moves = [("spot", usdc)] + ([] if dex_abstraction else [("", math.floor(main * 100) / 100)])
            for source, amount in moves:
                if amount < min_usd:
                    continue
                if self._is_main_wallet():
                    r = self.ex.send_asset(self.address, source, target, self._usdc_token(), amount)
                    if isinstance(r, dict) and r.get("status") == "ok":
                        out.setdefault("moved", []).append({"from": source or "perp", "to": target or "perp", "usdc": amount})
                        continue
                    out["transfer_error"] = str(r)[:200]
                actions.append({
                    "code": "hl_move_usdc", "venue": self.venue, "usd": amount,
                    "from": source or "perp", "to": target or "perp",
                    "message": (f"Move {amount:.2f} USDC on Hyperliquid from {source or 'the main perp dex'} to "
                                f"{'the main perp dex' if not target else 'the xyz dex'} with the desk's main wallet "
                                "(Portfolio -> Transfer). The agent key can't sign transfers. Switching the account "
                                "to unified mode once makes spot USDC usable without transfers."),
                })
        self._actions = actions
        if actions:
            out["action_needed"] = actions
        return out

    def _usdc_token(self) -> str:
        """sendAsset names tokens as NAME:tokenId."""
        meta = self.info.spot_meta()
        t = next((t for t in meta["tokens"] if t["name"] == "USDC"), None)
        if not t or not t.get("tokenId"):
            raise VenueError("hyperliquid: USDC token id not in spot meta")
        return f"USDC:{t['tokenId']}"

    def set_leverage(self, symbol: str, leverage: float, isolated: bool = False) -> None:
        r = self.ex.update_leverage(int(leverage), symbol, is_cross=not isolated)
        if not isinstance(r, dict) or r.get("status") != "ok":
            raise VenueError(f"hyperliquid: leverage on {symbol}: {r}")
        self._lev_set.add(symbol)

    def market(self, symbol, side, size_usd, ref_price, *, reduce_only=False, slippage_bps=30.0,
               isolated=False) -> Fill:
        sz = round_size(size_usd / ref_price, self._sz_decimals(symbol))
        if sz <= 0:
            raise VenueError(f"hyperliquid: ${size_usd:.2f} is below one lot of {symbol}")
        if not reduce_only and symbol not in self._lev_set:
            self.set_leverage(symbol, self.leverage, isolated)
        is_buy = side == "long"
        px = self.ex._slippage_price(symbol, is_buy, slippage_bps / 10_000, ref_price)
        resp = self.ex.order(symbol, is_buy, sz, px, {"limit": {"tif": "Ioc"}}, reduce_only=reduce_only)
        filled, avg, oid = parse_fill(resp, symbol, side)
        return Fill(symbol=symbol, side=side, price=avg, size_usd=filled * avg, order_id=oid, raw=resp)

    def close(self, symbol, ref_price) -> Fill | None:
        for p in self.positions():
            if p.symbol == symbol:
                side = "short" if p.side == "long" else "long"
                resp = self.ex.market_close(symbol, px=ref_price, slippage=0.008)
                filled, avg, oid = parse_fill(resp, symbol, side)
                return Fill(symbol=symbol, side=side, price=avg, size_usd=filled * avg, order_id=oid, raw=resp)
        return None
