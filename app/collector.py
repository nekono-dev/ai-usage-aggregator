"""ローカルセッションログの走査パーサ。

環境変数 LOG_DIRS にカンマ区切りで「agent名=パス」を指定する。
例: LOG_DIRS=claude-code=/logs/claude,codex=/logs/codex,pi=/logs/pi

冪等性は処理済み行数の保持ではなく、レコードの source_id の重複排除
（store 側の UNIQUE 制約 + INSERT OR IGNORE）で担保する。そのため
再起動しても、同じファイルを最初から読み直しても二重登録されない。
読み終えた位置もメモリに控えるが、これは追記分だけを読んで速くする
ためのもので、失われても結果は変わらない。

課金種別（billing）: これらの CLI は通常サブスクリプション契約で使うため、
コレクタが登録するレコードの billing は既定で "subscription" とする
（環境変数 COLLECTOR_BILLING で変更可）。サブスク利用は API 課金ではない
ので、コスト換算はあくまで API リスト価格での参考値として扱うこと。

想定フォーマットと違う行は無理に解釈せずスキップする。1行の失敗で
全体が落ちないよう、パースは行単位で例外を握りつぶす。
"""
from __future__ import annotations

import hashlib
import json
import os
import threading
from dataclasses import dataclass, replace
from datetime import datetime, timezone
from pathlib import Path

from . import store

COLLECTOR_BILLING = os.environ.get("COLLECTOR_BILLING", "subscription")
if COLLECTOR_BILLING not in ("api", "subscription", "unknown"):
    COLLECTOR_BILLING = "subscription"


def _iso_utc(ts) -> str | None:
    """ISO文字列 / epoch秒 / epochミリ秒 を ISO8601 UTC 文字列に正規化する。"""
    if ts is None:
        return None
    if isinstance(ts, (int, float)):
        sec = ts / 1000 if ts > 1e12 else ts
        return datetime.fromtimestamp(sec, tz=timezone.utc).isoformat()
    if isinstance(ts, str):
        try:
            dt = datetime.fromisoformat(ts.replace("Z", "+00:00"))
        except ValueError:
            return None
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc).isoformat()
    return None


def _hash_id(*parts: str) -> str:
    return hashlib.sha256(":".join(parts).encode("utf-8")).hexdigest()


@dataclass
class _Position:
    """1ファイルをどこまで読んだか。改行で終わる行までを読み終えたとみなす。"""
    offset: int = 0
    lineno: int = 0
    tail: bytes = b""  # offset 直前の内容。追記ではなく書き換えられたことの検出用
    model: str = "unknown"  # Codex 用。直前までに現れたモデル名


_TAIL_BYTES = 64


def _resume(path: Path, pos: _Position | None) -> _Position:
    """続きから読めるなら控えの写しを、読めないなら先頭を指す位置を返す。"""
    if pos is None or pos.offset == 0:
        return _Position()
    with path.open("rb") as f:
        f.seek(pos.offset - len(pos.tail))
        if f.read(len(pos.tail)) != pos.tail:
            return _Position()
    return replace(pos)


def _iter_jsonl(path: Path, pos: _Position):
    """pos の続きから (行番号, dict) を順に返し、pos を進める。壊れた行はスキップ。

    改行で終わらない最終行は書き込み途中かもしれないため、読めれば返すが
    pos は進めず、次回もう一度読む（重複は source_id で除かれる）。
    """
    try:
        with path.open("rb") as f:
            f.seek(pos.offset)
            for lineno, raw in enumerate(f, start=pos.lineno + 1):
                if raw.endswith(b"\n"):
                    pos.offset += len(raw)
                    pos.lineno = lineno
                    pos.tail = raw[-_TAIL_BYTES:]
                line = raw.decode("utf-8", errors="replace").strip()
                if not line:
                    continue
                try:
                    obj = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if isinstance(obj, dict):
                    yield lineno, obj
    except OSError:
        return


# --- Claude Code -------------------------------------------------------------
# ~/.claude/projects 配下の **/*.jsonl。type == "assistant" の行に
# message.usage（input_tokens / output_tokens / cache_read_input_tokens /
# cache_creation_input_tokens）と message.model、timestamp、message.id が入る。
# 同一 message.id の行が複数回現れる（ストリーミングの途中経過）ため、
# source_id に message.id を含めることで最初の1件だけが登録される。

def parse_claude_code(path: Path, pos: _Position) -> list[dict]:
    records = []
    for _lineno, obj in _iter_jsonl(path, pos):
        try:
            if obj.get("type") != "assistant":
                continue
            msg = obj.get("message") or {}
            usage = msg.get("usage")
            msg_id = msg.get("id")
            if not usage or not msg_id:
                continue
            occurred = _iso_utc(obj.get("timestamp"))
            if occurred is None:
                continue
            request_id = obj.get("requestId")
            source_id = f"claude-code:{msg_id}:{request_id}" if request_id else f"claude-code:{msg_id}"
            records.append({
                "source_id": source_id,
                "occurred_at": occurred,
                "agent": "claude-code",
                "billing": COLLECTOR_BILLING,
                "provider": "anthropic",
                "model": msg.get("model") or "unknown",
                "input_tokens": usage.get("input_tokens", 0),
                "output_tokens": usage.get("output_tokens", 0),
                "cache_read_tokens": usage.get("cache_read_input_tokens", 0),
                "cache_write_tokens": usage.get("cache_creation_input_tokens", 0),
            })
        except Exception:
            continue
    return records


# --- Codex -------------------------------------------------------------------
# ~/.codex/sessions 配下の rollout **/*.jsonl。payload.type == "token_count" の
# イベントに payload.info.last_token_usage（input_tokens / cached_input_tokens /
# output_tokens）が入る。
# 注意: Codex の input_tokens には cached_input_tokens が含まれる仕様なので、
# 二重計算を避けるため input_tokens には cached を差し引いた値を格納し、
# cached 分は cache_read_tokens に入れる。
# モデル名は同一ファイル内の turn_context 行（payload.model）から拾う。

def parse_codex(path: Path, pos: _Position) -> list[dict]:
    records = []
    for lineno, obj in _iter_jsonl(path, pos):
        try:
            payload = obj.get("payload") or {}
            if payload.get("model"):
                pos.model = payload["model"]
            if payload.get("type") != "token_count":
                continue
            info = payload.get("info") or {}
            usage = info.get("last_token_usage")
            if not usage:
                continue
            occurred = _iso_utc(obj.get("timestamp"))
            if occurred is None:
                continue
            input_total = int(usage.get("input_tokens", 0))
            cached = int(usage.get("cached_input_tokens", 0))
            records.append({
                "source_id": "codex:" + _hash_id(str(path), str(lineno), occurred),
                "occurred_at": occurred,
                "agent": "codex",
                "billing": COLLECTOR_BILLING,
                "provider": "openai",
                "model": info.get("model") or pos.model,
                "input_tokens": max(input_total - cached, 0),
                "output_tokens": int(usage.get("output_tokens", 0)),
                "cache_read_tokens": cached,
                "cache_write_tokens": 0,
            })
        except Exception:
            continue
    return records


# --- pi ----------------------------------------------------------------------
# ~/.pi/agent/sessions 配下の **/*.jsonl。type == "message" の行の
# message（role == "assistant"）に usage（input / output / cacheRead /
# cacheWrite）と model が入る。timestamp は行側（ISO文字列）または
# message 側（epochミリ秒）のどちらかにある。

def parse_pi(path: Path, pos: _Position) -> list[dict]:
    records = []
    for lineno, obj in _iter_jsonl(path, pos):
        try:
            msg = obj.get("message") or {}
            if msg.get("role") != "assistant":
                continue
            usage = msg.get("usage")
            if not usage:
                continue
            occurred = _iso_utc(obj.get("timestamp") or msg.get("timestamp"))
            if occurred is None:
                continue
            records.append({
                "source_id": "pi:" + _hash_id(str(path), str(lineno)),
                "occurred_at": occurred,
                "agent": "pi",
                "billing": COLLECTOR_BILLING,
                "provider": "",
                "model": msg.get("model") or "unknown",
                "input_tokens": int(usage.get("input", 0)),
                "output_tokens": int(usage.get("output", 0)),
                "cache_read_tokens": int(usage.get("cacheRead", 0)),
                "cache_write_tokens": int(usage.get("cacheWrite", 0)),
            })
        except Exception:
            continue
    return records


PARSERS = {
    "claude-code": parse_claude_code,
    "codex": parse_codex,
    "pi": parse_pi,
}


def configured_dirs() -> list[tuple[str, Path]]:
    """LOG_DIRS を [(agent, path), ...] に変換する。不正な要素は無視。"""
    out: list[tuple[str, Path]] = []
    for part in os.environ.get("LOG_DIRS", "").split(","):
        part = part.strip()
        if not part or "=" not in part:
            continue
        agent, _, raw_path = part.partition("=")
        agent = agent.strip()
        if agent in PARSERS and raw_path.strip():
            out.append((agent, Path(raw_path.strip())))
    return out


# 登録まで終えたファイルの (更新時刻, サイズ) と読み終えた位置。変わって
# いなければ読まず、増えていれば続きだけを読む。
# メモリ上だけに持つため、起動後の最初の1回は全ファイルを読む
_DONE_FILES: dict[tuple[str, str], tuple[tuple[int, int], _Position]] = {}
# 定期収集と管理 API からの即時収集が重ならないようにする
_COLLECT_LOCK = threading.Lock()


def collect_once(wait: bool = True) -> dict | None:
    """設定された全ディレクトリを1回走査し、新規レコードを登録する。

    前回から変わったファイルの追記分だけを読む。戻り値の seen は今回
    読んだレコード数。wait=False のとき、別の収集が実行中なら待たずに
    None を返す。
    """
    if not _COLLECT_LOCK.acquire(blocking=wait):
        return None
    try:
        return _collect_changed()
    finally:
        _COLLECT_LOCK.release()


def _collect_changed() -> dict:
    total_inserted = 0
    total_seen = 0
    for agent, base in configured_dirs():
        if not base.is_dir():
            continue
        parser = PARSERS[agent]
        for path in sorted(base.rglob("*.jsonl")):
            key = (agent, str(path))
            try:
                # 読んでいる間の追記を次回拾えるよう、読む前の状態を控える
                st = path.stat()
                signature = (st.st_mtime_ns, st.st_size)
                done, pos = _DONE_FILES.get(key, (None, None))
                if done == signature:
                    continue
                # 解析側は読めないファイルを空として扱うため、先に開けるか確かめる
                with path.open("rb"):
                    pass
                pos = _resume(path, pos)
                records = parser(path, pos)
            except Exception:
                continue
            if records:
                inserted, _skipped = store.insert_records(records)
                total_inserted += inserted
                total_seen += len(records)
            _DONE_FILES[key] = (signature, pos)
    return {"inserted": total_inserted, "seen": total_seen}
