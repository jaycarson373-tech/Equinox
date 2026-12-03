"""Hyperliquid HIP-3 "xyz" dex (stocks, commodities, FX, indexes), through the official SDK.

Auth: an API ("agent") wallet approved on app.hyperliquid.xyz for your main account. The agent
key can trade but cannot withdraw. The bot gets the agent key and the main account address.

Collateral: xyz is a separate clearinghouse with USDC collateral. Turn on DEX abstraction for
the account, or move USDC to the xyz dex, before the bot trades.

Funding from Solana: $EQX's fees arrive as SOL through the account's Solana deposit address (Hyperliquid's
Unit bridge), so they land on spot as USOL. `sweep_spot` sells USOL for USDC on the USOL/USDC book and then
tries to move the USDC to perps. If the account doesn't let the agent key move it, the log says so.
"""
from __future__ import annotations

import math

from .base import Fill, Position, TradingClient, VenueError

DEX = "xyz"
SPOT_COIN = "USOL"   # SOL bridged in from Solana by Unit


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
                            liquidation=float(liq) if liq else None))
    return out


class HyperliquidTrader(TradingClient):
    venue = "Hyperliquid"

    def __init__(self, exchange, account_address: str, leverage: int = 3):
        self.ex = exchange                      # hyperliquid.exchange.Exchange
        self.info = exchange.info
        self.address = account_address
        self.leverage = int(leverage)
        self._lev_set: set[str] = set()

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
        """xyz account value, plus USDC on the main perp dex, plus spot USDC and USOL still to be swept."""
        xyz = float(self.info.user_state(self.address, DEX)["marginSummary"]["accountValue"])
        main = float(self.info.user_state(self.address)["marginSummary"]["accountValue"])
        return xyz + main + self.spot_value_usd()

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
        """Sell bridged-in USOL for USDC, then try to move spot USDC to perps. Returns what happened."""
        bal, name, mid, dec = self._spot()
        out: dict = {"usol": bal.get(SPOT_COIN, 0.0), "spot_usdc": bal.get("USDC", 0.0)}
        if name and mid > 0 and out["usol"] * mid >= min_usd:
            sz = round_size(out["usol"], dec)
            px = float(f"{mid * (1 - slippage_bps / 10_000):.5g}")
            filled, avg, _ = parse_fill(self.ex.order(name, False, sz, px, {"limit": {"tif": "Ioc"}}), name, "short")
            out.update(sold_usol=filled, avg_px=avg, got_usdc=round(filled * avg, 2))
            out["spot_usdc"] += filled * avg
        usdc = math.floor(out["spot_usdc"] * 100) / 100
        if usdc >= min_usd:
            r = self.ex.usd_class_transfer(usdc, True)
            if isinstance(r, dict) and r.get("status") == "ok":
                out["moved_to_perps"] = usdc
            else:
                out["transfer_needed"] = usdc
                out["transfer_error"] = str(r)[:200]
        return out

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
