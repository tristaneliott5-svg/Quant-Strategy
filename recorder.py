"""Read completed index-futures bars from VeighNa DataRecorder's SQLite database."""

from __future__ import annotations

import math
import re
import sqlite3
from collections.abc import Iterable, Iterator
from contextlib import closing
from datetime import datetime, time, timedelta, timezone, tzinfo
from itertools import groupby
from operator import itemgetter
from pathlib import Path
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

MARKET_TIMEZONE = timezone(timedelta(hours=8))
SESSIONS = ((time(9, 30), time(11, 30)), (time(13), time(15)))
WINDOW_MINUTES = 15
MINUTE_QUERY = """
    SELECT datetime, open_price, high_price, low_price, close_price, volume, open_interest
    FROM dbbardata
    WHERE symbol = ? AND exchange = 'CFFEX' AND interval = '1m'
    ORDER BY datetime
"""


def _read_minutes(rows: Iterable[tuple], database_zone: tzinfo) -> Iterator[tuple]:
    last_start = None
    for timestamp, *values in rows:
        try:
            start = datetime.fromisoformat(timestamp)
            if start.tzinfo is None:
                start = start.replace(tzinfo=database_zone)
            start = start.astimezone(MARKET_TIMEZONE)
        except (TypeError, ValueError) as error:
            raise ValueError(f"行情库包含无效时间戳：{timestamp!r}") from error
        if start.second or start.microsecond:
            raise ValueError(f"1 分钟行情时间戳未对齐到整分钟：{timestamp}")
        if not any(opens <= start.time() < closes for opens, closes in SESSIONS):
            continue
        if last_start is not None and start <= last_start:
            raise ValueError(f"1 分钟行情的时间戳重复或顺序错误：{timestamp}")
        last_start = start

        try:
            prices = tuple(float(value) for value in values)
        except (TypeError, ValueError) as error:
            raise ValueError(f"1 分钟行情包含非数字字段：{timestamp}") from error
        opening, high, low, close, volume, open_interest = prices
        if not all(math.isfinite(value) for value in prices) or not (
            0 < low <= min(opening, close)
            and max(opening, close) <= high
            and volume >= 0
            and open_interest >= 0
        ):
            raise ValueError(f"1 分钟行情的价格、成交量或持仓量无效：{timestamp}")

        window_end = start + timedelta(minutes=WINDOW_MINUTES - start.minute % WINDOW_MINUTES)
        yield window_end, prices


def load_recorder_bars(
    path: str | Path, symbol: str, *, database_timezone: str = "Asia/Shanghai"
) -> list[dict]:
    """Read 1m start times and label complete 15m index-futures windows at their close.

    VeighNa stores naïve datetimes in the recorder's configured database.timezone.
    Supply that setting if it differs from Asia/Shanghai. Output uses UTC+08:00.
    Only the two daily CFFEX index-futures sessions are included. Windows without
    all 15 distinct minutes are skipped without filling missing prices or volume.
    """
    symbol = symbol.strip().upper()
    if not re.fullmatch(r"(?:IC|IF|IH|IM)[0-9]{4}", symbol):
        raise ValueError("合约应为中金所股指期货代码，例如 IC2612")
    try:
        database_zone = (
            MARKET_TIMEZONE if database_timezone == "Asia/Shanghai" else ZoneInfo(database_timezone)
        )
    except (ValueError, ZoneInfoNotFoundError) as error:
        raise ValueError(f"无法使用行情库时区：{database_timezone!r}") from error

    database = Path(path).expanduser().resolve()
    bars = []
    try:
        with closing(sqlite3.connect(f"{database.as_uri()}?mode=ro", uri=True, timeout=2)) as connection:
            rows = connection.execute(MINUTE_QUERY, (symbol,))
            for window_end, window in groupby(_read_minutes(rows, database_zone), key=itemgetter(0)):
                samples = [values for _, values in window]
                if len(samples) != WINDOW_MINUTES:
                    continue
                bars.append(
                    {
                        "datetime": window_end.isoformat(timespec="seconds"),
                        "open": samples[0][0],
                        "high": max(sample[1] for sample in samples),
                        "low": min(sample[2] for sample in samples),
                        "close": samples[-1][3],
                        "volume": math.fsum(sample[4] for sample in samples),
                        "open_interest": samples[-1][5],
                    }
                )
    except sqlite3.DatabaseError as error:
        raise ValueError(f"无法读取 VeighNa SQLite 行情库 {database}：{error}") from error
    return bars
