"""Deterministic futures market replay and SQLite persistence."""

from __future__ import annotations

import csv
import hashlib
import json
import math
import sqlite3
from collections.abc import Iterable, Mapping
from contextlib import closing
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path


SYMBOL = "IC2606"
INTERVAL = "15m"
ENGINE_VERSION = 1
MARKET_TIMEZONE = timezone(timedelta(hours=8))


def _number(value: object, label: str) -> float:
    try:
        number = float(value)
    except (TypeError, ValueError) as error:
        raise ValueError(f"{label} must be a number") from error
    if not math.isfinite(number):
        raise ValueError(f"{label} must be finite")
    return number


def _canonical_bars(rows: Iterable[Mapping[str, object]]) -> list[dict]:
    bars = []
    for row_number, row in enumerate(rows, 1):
        timestamp = row.get("datetime") or row.get("timestamp") or row.get("date")
        try:
            parsed = datetime.fromisoformat(str(timestamp))
        except ValueError as error:
            raise ValueError(f"Invalid datetime in bar {row_number}: {timestamp!r}") from error
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=MARKET_TIMEZONE)
        else:
            parsed = parsed.astimezone(MARKET_TIMEZONE)
        if parsed.microsecond:
            raise ValueError(f"Bar {row_number} contains a subsecond datetime")

        bar = {"datetime": parsed.isoformat(timespec="seconds")}
        for field in ("open", "high", "low", "close"):
            bar[field] = _number(row.get(field), f"Bar {row_number} {field}")
        if not (
            0 < bar["low"] <= min(bar["open"], bar["close"])
            and max(bar["open"], bar["close"]) <= bar["high"]
        ):
            raise ValueError(f"Inconsistent OHLC values in bar {row_number}")

        interest = row.get("open_interest", row.get("hold", 0))
        bar["volume"] = _number(row.get("volume", 0), f"Bar {row_number} volume")
        bar["open_interest"] = _number(interest, f"Bar {row_number} open interest")
        if min(bar["volume"], bar["open_interest"]) < 0:
            raise ValueError(f"Negative volume or open interest in bar {row_number}")
        bars.append(bar)

    if not bars:
        raise ValueError("At least one market bar is required")
    bars.sort(key=lambda bar: bar["datetime"])
    if len({bar["datetime"] for bar in bars}) != len(bars):
        raise ValueError("Duplicate market bar datetime")
    return bars


def load_bars(csv_path: str | Path) -> list[dict]:
    """Read a CSV snapshot and return ascending, normalized market bars."""
    with Path(csv_path).open(encoding="utf-8-sig", newline="") as source:
        return _canonical_bars(csv.DictReader(source))


def _encode(value: object) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)


def _identify_run(bars: list[dict], config: Mapping[str, float], symbol: str, interval: str) -> str:
    payload = {
        "engine_version": ENGINE_VERSION,
        "symbol": symbol,
        "interval": interval,
        "config": config,
        "bars": bars,
    }
    return hashlib.sha256(_encode(payload).encode("utf-8")).hexdigest()


@dataclass
class _Account:
    id: str
    name: str
    description: str
    peak_equity: float
    position: int = 0
    target: int = 0
    entry_price: float | None = None
    entry_time: str | None = None
    realized_pnl: float = 0.0
    unrealized_pnl: float = 0.0
    max_drawdown_pct: float = 0.0
    fill_count: int = 0
    signal_count: int = 0
    last_signal: dict | None = None

    def execute(self, bar: dict, fee: float, slippage: float, multiplier: float, bar_duration: timedelta) -> list[dict]:
        """Fill the previous bar's target at this bar's open, one leg per contract."""
        if self.position == self.target:
            return []

        direction = 1 if self.target > self.position else -1
        side = "buy" if direction == 1 else "sell"
        price = bar["open"] + direction * slippage
        if price <= 0:
            raise ValueError("Slippage generated a non-positive fill price")
        # The source dates every bar at its close; retain that label for the replay timeline.
        bar_open = datetime.fromisoformat(bar["datetime"]) - bar_duration
        executed_at = bar_open.isoformat(timespec="seconds")
        fills = []
        while self.position != self.target:
            old_position = self.position
            self.position += direction
            realized = -fee
            if old_position == 0:
                action = "open_long" if self.position == 1 else "open_short"
                self.entry_price = price
                self.entry_time = executed_at
            else:
                action = "close_long" if old_position == 1 else "close_short"
                realized += (price - self.entry_price) * old_position * multiplier
                self.entry_price = None
                self.entry_time = None

            self.realized_pnl += realized
            self.fill_count += 1
            fills.append({
                "datetime": bar["datetime"],
                "executed_at": executed_at,
                "signal_datetime": self.last_signal["datetime"],
                "strategy_id": self.id,
                "strategy_name": self.name,
                "action": action,
                "side": side,
                "quantity": 1,
                "price": round(price, 8),
                "fee": fee,
                "realized_pnl": round(realized, 2),
                "position": self.position,
            })
        return fills

    def mark(self, close: float, initial_cash: float, multiplier: float, fee: float) -> dict:
        self.unrealized_pnl = 0.0
        if self.entry_price is not None:
            self.unrealized_pnl = (close - self.entry_price) * self.position * multiplier
        equity = initial_cash + self.realized_pnl + self.unrealized_pnl
        self.peak_equity = max(self.peak_equity, equity)
        drawdown = _drawdown(equity, self.peak_equity)
        self.max_drawdown_pct = max(self.max_drawdown_pct, drawdown)
        return {
            "position": self.position,
            "target": self.target,
            "entry_price": None if self.entry_price is None else round(self.entry_price, 8),
            "entry_time": self.entry_time,
            "last_signal": self.last_signal,
            "realized_pnl": round(self.realized_pnl, 2),
            "unrealized_pnl": round(self.unrealized_pnl, 2),
            "equity": round(equity, 2),
            "return_pct": _return_pct(equity, initial_cash),
            "drawdown_pct": round(drawdown, 4),
            "max_drawdown_pct": round(self.max_drawdown_pct, 4),
            "fee_paid": round(self.fill_count * fee, 2),
            "fill_count": self.fill_count,
            "signal_count": self.signal_count,
        }

    def signal(self, target: int, bar: dict) -> dict | None:
        if target == self.position:
            return None
        if target == 0:
            action = "close_long" if self.position == 1 else "close_short"
        elif self.position == 0:
            action = "open_long" if target == 1 else "open_short"
        else:
            action = "reverse_long" if target == 1 else "reverse_short"
        self.target = target
        self.signal_count += 1
        self.last_signal = {
            "datetime": bar["datetime"],
            "strategy_id": self.id,
            "strategy_name": self.name,
            "action": action,
            "target": target,
            "price": bar["close"],
        }
        return self.last_signal


def _return_pct(equity: float, basis: float) -> float:
    return round((equity / basis - 1) * 100, 4)


def _drawdown(equity: float, peak: float) -> float:
    return (peak - equity) / peak * 100


def _ma_target(closes: list[float], index: int, position: int) -> int:
    if index < 20:
        return position
    fast = sum(closes[index - 7:index + 1]) / 8
    slow = sum(closes[index - 20:index + 1]) / 21
    return int(fast > slow) - int(fast < slow)


def _breakout_target(bars: list[dict], index: int, position: int) -> int:
    if index < 20:
        return position
    price = bars[index]["close"]
    prior = bars[index - 20:index]
    if price > max(bar["high"] for bar in prior):
        return 1
    if price < min(bar["low"] for bar in prior):
        return -1
    recent = prior[-10:]
    if position == 1 and price < min(bar["low"] for bar in recent):
        return 0
    if position == -1 and price > max(bar["high"] for bar in recent):
        return 0
    return position


def _rsi_target(closes: list[float], index: int, position: int) -> int:
    if index < 14:
        return position
    changes = [closes[i] - closes[i - 1] for i in range(index - 13, index + 1)]
    gains = sum(max(change, 0.0) for change in changes)
    losses = sum(max(-change, 0.0) for change in changes)
    rsi = 100 * gains / (gains + losses) if gains or losses else 50
    if position == 1:
        return 0 if rsi >= 50 else 1
    if position == -1:
        return 0 if rsi <= 50 else -1
    if rsi <= 30:
        return 1
    if rsi >= 70:
        return -1
    return 0


def run_replay(
    bars: Iterable[Mapping[str, object]],
    initial_cash: float = 100_000.0,
    fee: float = 10.0,
    slippage: float = 0.2,
    multiplier: float = 200,
    *,
    symbol: str = SYMBOL,
    interval: str = INTERVAL,
    custom_strategy: dict | None = None,
) -> dict:
    """Replay independent one-contract strategies and aggregate as an equal-weight portfolio.

    Signals use closed bars. Each leg fills at the next available bar's open plus adverse
    slippage. Fees are per leg and realized immediately. Open positions stay marked to
    market and outstanding signals remain pending when the snapshot ends.
    """
    bars = _canonical_bars(bars)
    symbol = symbol.strip().upper()
    if not symbol:
        raise ValueError("Symbol is required")
    interval = interval.strip().lower()
    minutes = interval[:-1]
    if not interval.endswith("m") or not minutes.isascii() or not minutes.isdecimal() or int(minutes) <= 0:
        raise ValueError("Interval must be a positive number of minutes, such as '15m'")
    bar_duration = timedelta(minutes=int(minutes))
    interval = f"{int(minutes)}m"
    initial_cash = _number(initial_cash, "initial_cash")
    fee = _number(fee, "fee")
    slippage = _number(slippage, "slippage")
    multiplier = _number(multiplier, "multiplier")
    if initial_cash <= 0 or multiplier <= 0 or fee < 0 or slippage < 0:
        raise ValueError("Initial cash and multiplier must be positive; fee and slippage must be nonnegative")
    config = {
        "initial_cash": initial_cash,
        "fee": fee,
        "slippage": slippage,
        "multiplier": multiplier,
    }

    accounts = [
        _Account("ma", "双均线趋势", "8 / 21 周期均线方向，快线在上做多，在下做空。", initial_cash),
        _Account("breakout", "区间突破", "突破前 20 根高低点入场，反向突破前 10 根区间退出。", initial_cash),
        _Account("rsi", "RSI 均值回归", "14 周期 RSI 到达 30 或 70 入场，回到 50 退出。", initial_cash),
    ]
    if custom_strategy is not None:
        from strategy_import import strategy_target, validate
        validate(custom_strategy)
        accounts = [_Account("custom", custom_strategy["name"], "导入策略", initial_cash)]
    closes = [bar["close"] for bar in bars]
    signals, fills, equity_curve = [], [], []
    portfolio_peak = initial_cash
    portfolio_max_drawdown = 0.0
    for index, bar in enumerate(bars):
        for account in accounts:
            fills.extend(account.execute(bar, fee, slippage, multiplier, bar_duration))

        targets = (strategy_target(custom_strategy, bars, index, accounts[0].position),) if custom_strategy is not None else (
            _ma_target(closes, index, accounts[0].position),
            _breakout_target(bars, index, accounts[1].position),
            _rsi_target(closes, index, accounts[2].position),
        )
        marks = {}
        for account, target in zip(accounts, targets):
            signal = account.signal(target, bar)
            if signal is not None:
                signals.append(signal)
            marks[account.id] = account.mark(bar["close"], initial_cash, multiplier, fee)

        realized = sum(account.realized_pnl for account in accounts) / len(accounts)
        unrealized = sum(account.unrealized_pnl for account in accounts) / len(accounts)
        equity = initial_cash + realized + unrealized
        portfolio_peak = max(portfolio_peak, equity)
        drawdown = _drawdown(equity, portfolio_peak)
        portfolio_max_drawdown = max(portfolio_max_drawdown, drawdown)
        equity_curve.append({
            "datetime": bar["datetime"],
            "equity": round(equity, 2),
            "return_pct": _return_pct(equity, initial_cash),
            "drawdown_pct": round(drawdown, 4),
            "max_drawdown_pct": round(portfolio_max_drawdown, 4),
            "realized_pnl": round(realized, 2),
            "unrealized_pnl": round(unrealized, 2),
            "benchmark_return_pct": _return_pct(bar["close"], closes[0]),
            "strategies": marks,
        })

    latest = equity_curve[-1]
    previous_price = closes[-2] if len(closes) > 1 else closes[-1]
    summary = {
        "symbol": symbol,
        "interval": interval,
        "bar_count": len(bars),
        "start": bars[0]["datetime"],
        "end": bars[-1]["datetime"],
        "last_price": closes[-1],
        "previous_price": previous_price,
        "price_change_pct": _return_pct(closes[-1], previous_price),
        "signal_count": len(signals),
        "fill_count": len(fills),
        "long_count": sum(account.position == 1 for account in accounts),
        "short_count": sum(account.position == -1 for account in accounts),
        "flat_count": sum(account.position == 0 for account in accounts),
        "pending_count": sum(account.position != account.target for account in accounts),
        "equity": latest["equity"],
        "return_pct": latest["return_pct"],
        "max_drawdown_pct": latest["max_drawdown_pct"],
        "realized_pnl": latest["realized_pnl"],
        "unrealized_pnl": latest["unrealized_pnl"],
        "benchmark_return_pct": latest["benchmark_return_pct"],
        "fee_paid": round(sum(fill["fee"] for fill in fills), 2),
    }
    strategies = [
        {"id": account.id, "name": account.name, "description": account.description, **latest["strategies"][account.id]}
        for account in accounts
    ]
    return {
        "run_id": _identify_run(bars, config if custom_strategy is None else {**config, "strategy": custom_strategy}, symbol, interval),
        "config": config,
        "summary": summary,
        "strategies": strategies,
        "bars": bars,
        "signals": signals,
        "fills": fills,
        "equity_curve": equity_curve,
    }


_SCHEMA = """
CREATE TABLE IF NOT EXISTS runs (
    run_id TEXT PRIMARY KEY,
    symbol TEXT NOT NULL,
    interval TEXT NOT NULL,
    start TEXT NOT NULL,
    end TEXT NOT NULL,
    config_json TEXT NOT NULL,
    result_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS market_bars (
    run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
    datetime TEXT NOT NULL,
    open REAL NOT NULL,
    high REAL NOT NULL,
    low REAL NOT NULL,
    close REAL NOT NULL,
    volume REAL NOT NULL,
    open_interest REAL NOT NULL,
    PRIMARY KEY (run_id, datetime)
);
CREATE TABLE IF NOT EXISTS signals (
    run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
    datetime TEXT NOT NULL,
    strategy_id TEXT NOT NULL,
    action TEXT NOT NULL,
    target INTEGER NOT NULL,
    price REAL NOT NULL,
    PRIMARY KEY (run_id, datetime, strategy_id)
);
CREATE TABLE IF NOT EXISTS fills (
    run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
    sequence INTEGER NOT NULL,
    datetime TEXT NOT NULL,
    executed_at TEXT NOT NULL,
    signal_datetime TEXT NOT NULL,
    strategy_id TEXT NOT NULL,
    action TEXT NOT NULL,
    side TEXT NOT NULL,
    quantity INTEGER NOT NULL,
    price REAL NOT NULL,
    fee REAL NOT NULL,
    realized_pnl REAL NOT NULL,
    position INTEGER NOT NULL,
    PRIMARY KEY (run_id, sequence),
    FOREIGN KEY (run_id, signal_datetime, strategy_id) REFERENCES signals (run_id, datetime, strategy_id)
);
CREATE TABLE IF NOT EXISTS equity_curve (
    run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
    datetime TEXT NOT NULL,
    equity REAL NOT NULL,
    return_pct REAL NOT NULL,
    drawdown_pct REAL NOT NULL,
    benchmark_return_pct REAL NOT NULL,
    strategies_json TEXT NOT NULL,
    PRIMARY KEY (run_id, datetime)
);
"""


def store_run(db_path: str | Path, bars: Iterable[Mapping[str, object]], result: dict) -> str:
    """Atomically store a replay; identical runs keep one set of rows."""
    bars = _canonical_bars(bars)
    run_id = result["run_id"]
    config = result["config"]
    summary = result["summary"]
    symbol = summary["symbol"]
    interval = summary["interval"]
    if run_id != _identify_run(bars, config, symbol, interval) or result["bars"] != bars:
        raise ValueError("Result does not match the supplied market bars and configuration")

    payload = _encode(result)
    if str(db_path) != ":memory:":
        Path(db_path).parent.mkdir(parents=True, exist_ok=True)

    with closing(sqlite3.connect(db_path, timeout=10)) as db:
        db.execute("PRAGMA foreign_keys = ON")
        db.executescript(_SCHEMA)
        with db:
            inserted = db.execute(
                "INSERT INTO runs VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (run_id) DO NOTHING",
                (run_id, symbol, interval, summary["start"], summary["end"], _encode(config), payload),
            )
            if inserted.rowcount == 0:
                stored = db.execute("SELECT result_json FROM runs WHERE run_id = ?", (run_id,)).fetchone()
                if stored[0] != payload:
                    raise ValueError("An existing run has different results for the same input")
                return run_id

            db.executemany(
                """INSERT INTO market_bars VALUES (:run_id, :datetime, :open, :high, :low, :close, :volume, :open_interest)""",
                ({"run_id": run_id, **bar} for bar in bars),
            )
            db.executemany(
                """INSERT INTO signals VALUES (:run_id, :datetime, :strategy_id, :action, :target, :price)""",
                ({"run_id": run_id, **signal} for signal in result["signals"]),
            )
            db.executemany(
                """INSERT INTO fills VALUES (
                    :run_id, :sequence, :datetime, :executed_at, :signal_datetime, :strategy_id, :action, :side,
                    :quantity, :price, :fee, :realized_pnl, :position
                )""",
                ({"run_id": run_id, "sequence": sequence, **fill} for sequence, fill in enumerate(result["fills"], 1)),
            )
            db.executemany(
                """INSERT INTO equity_curve VALUES (
                    :run_id, :datetime, :equity, :return_pct, :drawdown_pct, :benchmark_return_pct, :strategies_json
                )""",
                ({"run_id": run_id, "strategies_json": _encode(point["strategies"]), **point} for point in result["equity_curve"]),
            )
    return run_id
