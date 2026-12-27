"""SQLite による使用量レコードの蓄積と集計。

DB パスは環境変数 DB_PATH（既定 /data/usage.db）。
source_id の UNIQUE 制約 + INSERT OR IGNORE で、同じログ行を何度走査しても
二重登録されない（コレクタの冪等性はここで担保する）。
"""
from __future__ import annotations

import json
import os
import sqlite3
from datetime import datetime, timezone
from pathlib import Path

DB_PATH = os.environ.get("DB_PATH", "/data/usage.db")

SCHEMA = """
CREATE TABLE IF NOT EXISTS usage_records (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source_id TEXT NOT NULL UNIQUE,
    occurred_at TEXT NOT NULL,
    agent TEXT NOT NULL,
    provider TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT 'unknown',
    billing TEXT NOT NULL DEFAULT 'unknown',
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_usage_occurred_at ON usage_records (occurred_at);

-- 公式 Admin API から同期した API 利用の実績（ローカルログ計測とは別プレーン。
-- 二重計上を避けるため usage_records とは絶対に合算しない）。
-- 日付はプロバイダのバケット（UTC の暦日）。
CREATE TABLE IF NOT EXISTS api_usage_daily (
    provider TEXT NOT NULL,
    date TEXT NOT NULL,
    model TEXT NOT NULL,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    requests INTEGER NOT NULL DEFAULT 0,
    synced_at TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (provider, date, model)
);
-- レポート画面のレイアウト情報（カスタム配置、グラフの並び、表示設定）。
-- 単一利用者の画面設定なので1行だけ持ち、端末をまたいで共有する。
CREATE TABLE IF NOT EXISTS report_layout (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    revision INTEGER NOT NULL DEFAULT 0,
    layout_json TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS api_cost_daily (
    provider TEXT NOT NULL,
    date TEXT NOT NULL,
    group_key TEXT NOT NULL,
    amount_usd REAL NOT NULL DEFAULT 0,
    synced_at TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (provider, date, group_key)
);
"""

BILLING_KINDS = ("api", "subscription", "unknown")


def connect() -> sqlite3.Connection:
    Path(DB_PATH).parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    return conn


def init_db() -> None:
    with connect() as conn:
        conn.executescript(SCHEMA)
        # 旧スキーマ（billing 列なし）からの移行
        cols = {r[1] for r in conn.execute("PRAGMA table_info(usage_records)")}
        if "billing" not in cols:
            conn.execute("ALTER TABLE usage_records ADD COLUMN billing TEXT NOT NULL DEFAULT 'unknown'")


def insert_records(records: list[dict]) -> tuple[int, int]:
    """レコードを一括登録し、(inserted, skipped) 件数を返す。"""
    inserted = 0
    with connect() as conn:
        for r in records:
            billing = r.get("billing", "unknown")
            if billing not in BILLING_KINDS:
                billing = "unknown"
            cur = conn.execute(
                """INSERT OR IGNORE INTO usage_records
                   (source_id, occurred_at, agent, provider, model, billing,
                    input_tokens, output_tokens, cache_read_tokens, cache_write_tokens)
                   VALUES (:source_id, :occurred_at, :agent, :provider, :model, :billing,
                           :input_tokens, :output_tokens, :cache_read_tokens, :cache_write_tokens)""",
                {
                    "source_id": r["source_id"],
                    "occurred_at": r["occurred_at"],
                    "agent": r["agent"],
                    "provider": r.get("provider", ""),
                    "model": r.get("model") or "unknown",
                    "billing": billing,
                    "input_tokens": int(r.get("input_tokens", 0)),
                    "output_tokens": int(r.get("output_tokens", 0)),
                    "cache_read_tokens": int(r.get("cache_read_tokens", 0)),
                    "cache_write_tokens": int(r.get("cache_write_tokens", 0)),
                },
            )
            inserted += cur.rowcount
    return inserted, len(records) - inserted


# occurred_at が属する日本時間の暦日（0時区切り）。DB の時刻は UTC で持つ
_DAY_EXPR = "date(occurred_at, '+9 hours')"

_GROUP_EXPR = {
    "day": _DAY_EXPR,
    "model": "model",
    "agent": "agent",
    # 日×モデル: SQL は day と同じ（呼び出し側が model でも分ける）
    "day_model": _DAY_EXPR,
}


def aggregate(date_from: str, date_to: str, group_by: str) -> list[dict]:
    """期間内を group_by で集計する。

    コスト計算のために内部では (グループキー, model, billing) 単位で集計
    して返す。呼び出し側でモデル別単価を掛けてグループ単位に合算する。
    日付は日本時間の暦日で比較する。
    """
    expr = _GROUP_EXPR[group_by]
    with connect() as conn:
        rows = conn.execute(
            f"""SELECT {expr} AS grp, model, billing,
                       SUM(input_tokens) AS input_tokens,
                       SUM(output_tokens) AS output_tokens,
                       SUM(cache_read_tokens) AS cache_read_tokens,
                       SUM(cache_write_tokens) AS cache_write_tokens,
                       COUNT(*) AS records
                FROM usage_records
                WHERE {_DAY_EXPR} BETWEEN ? AND ?
                GROUP BY grp, model, billing
                ORDER BY grp, model, billing""",
            (date_from, date_to),
        ).fetchall()
    return [dict(r) for r in rows]


def timeline(since: int, bucket_sec: int) -> list[dict]:
    """since（epoch 秒）以降を bucket_sec 秒ごと・モデル別に集計する。

    start は各区切りの開始時刻（epoch 秒）。
    """
    # 索引を使うため、まず文字列比較で1日広めに絞ってから正確に比べる
    loose = datetime.fromtimestamp(since - 86400, timezone.utc).isoformat()
    epoch = "CAST(strftime('%s', occurred_at) AS INTEGER)"
    with connect() as conn:
        rows = conn.execute(
            f"""SELECT {epoch} / :step * :step AS start, model,
                       SUM(input_tokens) AS input_tokens,
                       SUM(output_tokens) AS output_tokens,
                       SUM(cache_read_tokens) AS cache_read_tokens,
                       SUM(cache_write_tokens) AS cache_write_tokens
                FROM usage_records
                WHERE occurred_at >= :loose AND {epoch} >= :since
                GROUP BY start, model
                ORDER BY start, model""",
            {"step": bucket_sec, "loose": loose, "since": since},
        ).fetchall()
    return [dict(r) for r in rows]


def totals_by_model(date_from: str, date_to: str) -> list[dict]:
    """期間内のモデル別・課金種別合計（summary 用）。"""
    with connect() as conn:
        rows = conn.execute(
            f"""SELECT model, billing,
                      SUM(input_tokens) AS input_tokens,
                      SUM(output_tokens) AS output_tokens,
                      SUM(cache_read_tokens) AS cache_read_tokens,
                      SUM(cache_write_tokens) AS cache_write_tokens,
                      COUNT(*) AS records
               FROM usage_records
               WHERE {_DAY_EXPR} BETWEEN ? AND ?
               GROUP BY model, billing
               ORDER BY model, billing""",
            (date_from, date_to),
        ).fetchall()
    return [dict(r) for r in rows]


# ------------------------------------------------------- 公式 API 同期分

def upsert_api_usage(rows: list[dict], synced_at: str) -> int:
    """公式 API の日次トークンを upsert する（再同期で改訂値に追随）。"""
    with connect() as conn:
        for r in rows:
            conn.execute(
                """INSERT INTO api_usage_daily
                   (provider, date, model, input_tokens, output_tokens,
                    cache_read_tokens, cache_write_tokens, requests, synced_at)
                   VALUES (:provider, :date, :model, :input_tokens, :output_tokens,
                           :cache_read_tokens, :cache_write_tokens, :requests, :synced_at)
                   ON CONFLICT (provider, date, model) DO UPDATE SET
                       input_tokens = excluded.input_tokens,
                       output_tokens = excluded.output_tokens,
                       cache_read_tokens = excluded.cache_read_tokens,
                       cache_write_tokens = excluded.cache_write_tokens,
                       requests = excluded.requests,
                       synced_at = excluded.synced_at""",
                {**r, "synced_at": synced_at},
            )
    return len(rows)


def upsert_api_cost(rows: list[dict], synced_at: str) -> int:
    """公式 API の日次実コストを upsert する。"""
    with connect() as conn:
        for r in rows:
            conn.execute(
                """INSERT INTO api_cost_daily
                   (provider, date, group_key, amount_usd, synced_at)
                   VALUES (:provider, :date, :group_key, :amount_usd, :synced_at)
                   ON CONFLICT (provider, date, group_key) DO UPDATE SET
                       amount_usd = excluded.amount_usd,
                       synced_at = excluded.synced_at""",
                {**r, "synced_at": synced_at},
            )
    return len(rows)


_API_GROUP_EXPR = {
    "day": "date",
    "model": "model",
    "provider": "provider",
}


def api_usage_aggregate(date_from: str, date_to: str, group_by: str) -> list[dict]:
    """公式 API 同期分のトークンを group_by で集計する。"""
    expr = _API_GROUP_EXPR[group_by]
    with connect() as conn:
        rows = conn.execute(
            f"""SELECT {expr} AS grp,
                       SUM(input_tokens) AS input_tokens,
                       SUM(output_tokens) AS output_tokens,
                       SUM(cache_read_tokens) AS cache_read_tokens,
                       SUM(cache_write_tokens) AS cache_write_tokens,
                       SUM(requests) AS requests
                FROM api_usage_daily
                WHERE date BETWEEN ? AND ?
                GROUP BY grp
                ORDER BY grp""",
            (date_from, date_to),
        ).fetchall()
    return [dict(r) for r in rows]


def api_totals_by_provider(date_from: str, date_to: str) -> list[dict]:
    """公式 API 同期分のプロバイダ別トークン合計と実コスト（summary 用）。"""
    with connect() as conn:
        tokens = conn.execute(
            """SELECT provider,
                      SUM(input_tokens) AS input_tokens,
                      SUM(output_tokens) AS output_tokens,
                      SUM(cache_read_tokens) AS cache_read_tokens,
                      SUM(cache_write_tokens) AS cache_write_tokens,
                      SUM(requests) AS requests
               FROM api_usage_daily
               WHERE date BETWEEN ? AND ?
               GROUP BY provider
               ORDER BY provider""",
            (date_from, date_to),
        ).fetchall()
        costs = conn.execute(
            """SELECT provider, SUM(amount_usd) AS amount_usd
               FROM api_cost_daily
               WHERE date BETWEEN ? AND ?
               GROUP BY provider""",
            (date_from, date_to),
        ).fetchall()
    cost_map = {r["provider"]: r["amount_usd"] for r in costs}
    result = []
    for r in tokens:
        d = dict(r)
        d["cost_usd"] = round(cost_map.pop(d["provider"], 0.0), 6)
        result.append(d)
    for provider, amount in cost_map.items():  # コストのみ存在するプロバイダ
        result.append({"provider": provider, "input_tokens": 0, "output_tokens": 0,
                       "cache_read_tokens": 0, "cache_write_tokens": 0,
                       "requests": 0, "cost_usd": round(amount, 6)})
    return result


def api_cost_by_day(date_from: str, date_to: str) -> list[dict]:
    """公式 API 同期分の実コストを日別に集計する。"""
    with connect() as conn:
        rows = conn.execute(
            """SELECT date AS grp, SUM(amount_usd) AS amount_usd
               FROM api_cost_daily
               WHERE date BETWEEN ? AND ?
               GROUP BY date
               ORDER BY date""",
            (date_from, date_to),
        ).fetchall()
    return [dict(r) for r in rows]


# ------------------------------------------------------- レポートのレイアウト

def get_report_layout() -> dict:
    """保存済みレイアウトを返す。未保存なら layout は None。"""
    init_db()
    with connect() as conn:
        row = conn.execute(
            "SELECT revision, layout_json, updated_at FROM report_layout WHERE id = 1"
        ).fetchone()
    if row is None:
        return {"revision": 0, "layout": None, "updated_at": None}
    return {
        "revision": row["revision"],
        "layout": json.loads(row["layout_json"]),
        "updated_at": row["updated_at"] or None,
    }


def patch_report_layout(patch: dict, create_only: bool = False) -> dict:
    """項目単位でレイアウトを更新する。

    別端末で別の項目を変えても上書きし合わないよう、渡された項目だけを
    置き換える。同じ項目は後から届いた値が残る。create_only は旧
    localStorage 値の移行用で、既に保存済みなら何も変えず現行値を返す。
    """
    init_db()
    now = datetime.now(timezone.utc).isoformat()
    with connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute(
            "SELECT revision, layout_json FROM report_layout WHERE id = 1"
        ).fetchone()
        if row is not None and create_only:
            return {
                "revision": row["revision"],
                "layout": json.loads(row["layout_json"]),
                "created": False,
            }
        layout = json.loads(row["layout_json"]) if row is not None else {}
        layout.update(patch)
        revision = (row["revision"] if row is not None else 0) + 1
        conn.execute(
            """INSERT INTO report_layout (id, revision, layout_json, updated_at)
               VALUES (1, ?, ?, ?)
               ON CONFLICT (id) DO UPDATE SET
                   revision = excluded.revision,
                   layout_json = excluded.layout_json,
                   updated_at = excluded.updated_at""",
            (revision, json.dumps(layout, ensure_ascii=False), now),
        )
    return {"revision": revision, "layout": layout, "created": row is None,
            "updated_at": now}
