#!/usr/bin/env python3
"""AI利用量の日次テーブルとグラフ（棒＋円＋折れ線）を生成する。

出力:
- usage_tables.md: 日次テーブル（Markdown、ベンダ別、モデル行は実測に
  現れたものだけ）
- usage.html: 週次・月次のモデル別推移の折れ線グラフ（モデル切替、
  前週／前月との比較）とモデル別棒グラフ（同じ枠の中）、日次推移の積み上げ面グラフ
  （範囲内の累積、Claude / Codex / トータル）と利用割合の円グラフ。
  ブロックはドラッグで並び替えでき、順序はサーバ側のレイアウト情報に
  保存される（単体HTMLでは localStorage）

対象日（JST）:
- 日次: 12:00 前は前日、12:00 以降は当日
- 週次・月次: 常に前日を末日とする（週次は7日間、月次は30日間）

データ取得（優先順）:
1. --daily-json / --weekly-json / --monthly-json で取得済み JSON を渡す
   （いずれも /v1/report?group_by=model の応答）
2. 環境変数 AGGREGATOR_API_KEY と AGGREGATOR_BASE_URL
   （既定 http://localhost:8000）で API から直接取得する
3. Muse カスタムコネクタのヘルパーがあればそれを使う

使い方: python3 usage_charts.py [--out DIR] [--date YYYY-MM-DD]
--date は日次テーブルの対象日の上書き（週次・月次の起点は変わらない）。
"""
from __future__ import annotations

import argparse
import json
import math
import os
import shutil
import subprocess
import sys
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

JST = timezone(timedelta(hours=9))
BASE = Path(__file__).resolve().parent
HELPER = Path.home() / "workspace/custom-connectors/custom.ai-usage-aggregator/bin/usage_api.py"

FAMILY_COLORS = {
    "Claude": ["#dc2626", "#ea580c", "#d97706", "#db2777", "#f59e0b", "#991b1b"],
    "Codex": ["#2563eb", "#7c3aed", "#0891b2", "#4f46e5", "#0d9488", "#1e40af"],
    "Other": ["#666666", "#888888"],
}
GROUPS = ("Claude", "Codex", "Other")


# ---------- データ取得 ----------

def _http_get(path: str) -> dict:
    base = os.environ.get("AGGREGATOR_BASE_URL", "http://localhost:8000").rstrip("/")
    key = os.environ["AGGREGATOR_API_KEY"]
    url = base + path
    if shutil.which("curl"):
        out = subprocess.run(
            ["curl", "-s", "-m", "60", "-H", f"Authorization: Bearer {key}", url],
            capture_output=True, text=True, check=True, timeout=90)
        return json.loads(out.stdout)
    req = urllib.request.Request(url, headers={"Authorization": f"Bearer {key}"})
    with urllib.request.urlopen(req, timeout=60) as resp:
        return json.loads(resp.read())


def _helper(*args: str) -> dict:
    out = subprocess.run(
        [sys.executable, str(HELPER), *args],
        capture_output=True, text=True, check=True, timeout=120)
    return json.loads(out.stdout)["body"]


def report_dates(now: datetime) -> dict:
    """対象日を決める（JST）。

    日次は 12:00 前は前日、12:00 以降は当日。週次・月次は常に前日を
    末日とする（週次は7日間、月次は30日間）。
    """
    today = now.date()
    yesterday = today - timedelta(days=1)
    return {
        "daily": today if now.hour >= 12 else yesterday,
        "week": (yesterday - timedelta(days=6), yesterday),
        "month": (yesterday - timedelta(days=29), yesterday),
    }


def _fetch_report(frm: str, to: str, group_by: str = "model") -> dict:
    if os.environ.get("AGGREGATOR_API_KEY"):
        return _http_get(f"/v1/report?group_by={group_by}&from={frm}&to={to}")
    if HELPER.exists():
        return _helper("report", "--group-by", group_by, "--from", frm, "--to", to)
    raise SystemExit(
        "データ取得手段がありません: --daily-json 等を渡すか、"
        "AGGREGATOR_API_KEY を設定してください")


def _days(report: dict, frm: str, to: str) -> list[dict]:
    """group_by=day の応答を期間内の全日分に整える（実測の無い日は 0）。"""
    from datetime import date as _date
    by_date = {g["group"]: g for g in report.get("groups", [])}
    out = []
    d = _date.fromisoformat(frm)
    end = _date.fromisoformat(to)
    while d <= end:
        g = by_date.get(d.isoformat())
        out.append({"date": d.isoformat(),
                    "total_tokens": g["total_tokens"] if g else 0,
                    "api_equivalent_cost_usd":
                        g["api_equivalent_cost_usd"] if g else 0.0})
        d += timedelta(days=1)
    return out


def _window(report: dict, frm: str, to: str) -> dict:
    """report 応答を summary の期間と同じ形（from/to/by_model）に直す。"""
    return {"from": frm, "to": to, "by_model": [
        {"model": g["group"], "total_tokens": g["total_tokens"],
         "api_equivalent_cost_usd": g["api_equivalent_cost_usd"],
         "records": g.get("records", 0),
         "input_tokens": g.get("input_tokens", 0),
         "output_tokens": g.get("output_tokens", 0),
         "cache_read_tokens": g.get("cache_read_tokens", 0),
         "cache_write_tokens": g.get("cache_write_tokens", 0)}
        for g in report.get("groups", [])]}


def _day_models(day: str) -> dict:
    """1日分のモデル別実測 {model: {total_tokens, api_equivalent_cost_usd}}。"""
    return {g["group"]: {"total_tokens": g["total_tokens"],
                         "api_equivalent_cost_usd": g["api_equivalent_cost_usd"]}
            for g in _fetch_report(day, day, "model").get("groups", [])}


def fetch_all(daily_date: str, week: tuple, month: tuple) -> tuple[dict, dict]:
    """(windows, daily report) を取得する。windows は last_7d/last_30d。"""
    wf, wt = week[0].isoformat(), week[1].isoformat()
    mf, mt = month[0].isoformat(), month[1].isoformat()
    body = {"last_7d": _window(_fetch_report(wf, wt), wf, wt),
            "last_30d": _window(_fetch_report(mf, mt), mf, mt)}
    body["last_7d"]["by_day"] = _days(_fetch_report(wf, wt, "day"), wf, wt)
    body["last_30d"]["by_day"] = _days(_fetch_report(mf, mt, "day"), mf, mt)
    # モデル別日次系列: 月次ウィンドウ＋その前月（モデル別推移の前期間
    # 比較用）の60日分。週次と前週はこの範囲に含まれる。日次推移の
    # ベンダ別系列はここから合算する。
    from concurrent.futures import ThreadPoolExecutor
    from datetime import date as _date
    end = _date.fromisoformat(mt)
    dates = [(end - timedelta(days=i)).isoformat() for i in range(59, -1, -1)]
    with ThreadPoolExecutor(max_workers=6) as ex:
        per_day = dict(zip(dates, ex.map(_day_models, dates)))
    body["by_day_models"] = per_day
    for w in ("last_7d", "last_30d"):
        for d in body[w]["by_day"]:
            vendors: dict = {}
            for model, v in per_day.get(d["date"], {}).items():
                agg = vendors.setdefault(group_of(model),
                                         {"total_tokens": 0,
                                          "api_equivalent_cost_usd": 0.0})
                agg["total_tokens"] += v["total_tokens"]
                agg["api_equivalent_cost_usd"] += v["api_equivalent_cost_usd"]
            d["vendors"] = vendors
    return body, _fetch_report(daily_date, daily_date)


# ---------- 整形 ----------

def group_of(model: str) -> str:
    if model.startswith("claude"):
        return "Claude"
    if model.startswith(("gpt", "codex", "o1", "o3", "o4")):
        return "Codex"
    return "Other"


def display_name(model: str) -> str:
    if model.startswith("claude-"):
        rest = model[len("claude-"):]
        parts = rest.split("-")
        return " ".join([parts[0].capitalize()] + [".".join(parts[1:])] if len(parts) > 1 else parts)
    if model.startswith("gpt-"):
        return "GPT-" + model[len("gpt-"):].replace("-sol", " Sol").replace("-luna", " Luna")
    return model


def fmt_m(tokens: int) -> str:
    return f"{tokens / 1_000_000:,.2f}M"


def models_of(window: dict, group: str | None = None) -> list[dict]:
    """その期間で実測のある（総トークン > 0）モデルを利用量の降順で返す。"""
    ms = [m for m in window.get("by_model", []) if m["total_tokens"] > 0
          and (group is None or group_of(m["model"]) == group)]
    return sorted(ms, key=lambda m: -m["total_tokens"])


def build_tables(daily: dict, daily_date: str) -> str:
    """日次テーブル。daily は /v1/report（group_by=model）の応答。"""
    rows = [{"model": g["group"], "total_tokens": g["total_tokens"],
             "api_equivalent_cost_usd": g["api_equivalent_cost_usd"],
             "records": g["records"]}
            for g in daily.get("groups", []) if g["total_tokens"] > 0]
    lines = []
    grand_tok = 0
    grand_cost = 0.0
    grand_records = 0
    for group in GROUPS:
        ms = sorted((m for m in rows if group_of(m["model"]) == group),
                    key=lambda m: -m["total_tokens"])
        if not ms:
            continue
        sub_tok = sum(m["total_tokens"] for m in ms)
        sub_cost = sum(m["api_equivalent_cost_usd"] for m in ms)
        grand_tok += sub_tok
        grand_cost += sub_cost
        grand_records += sum(m["records"] for m in ms)
        lines.append(f"**{group}（日次）**")
        lines.append("")
        lines.append("| モデル | 利用量 | API換算 |")
        lines.append("|---|---:|---:|")
        for m in ms:
            lines.append(f"| {display_name(m['model'])} | {fmt_m(m['total_tokens'])} "
                         f"| ${m['api_equivalent_cost_usd']:,.2f} |")
        lines.append(f"| **{group} 小計** | **{fmt_m(sub_tok)}** | **${sub_cost:,.2f}** |")
        lines.append("")
    lines.append(f"日次合計: {fmt_m(grand_tok)} / 換算 ${grand_cost:,.2f}"
                 f"（{grand_records}件、{daily_date}）")
    return "\n".join(lines)


# ---------- グラフ ----------

def assign_colors(body: dict) -> dict[str, str]:
    """モデル表示名 → 色。Claude は暖色系、Codex は寒色系で統一する。"""
    color_of: dict[str, str] = {}
    counters: dict[str, int] = {}

    def add(raw: str):
        name = display_name(raw)
        if name in color_of:
            return
        fam = group_of(raw)
        i = counters.get(fam, 0)
        counters[fam] = i + 1
        palette = FAMILY_COLORS[fam]
        color_of[name] = palette[i % len(palette)]

    names = set()
    for key in ("last_7d", "last_30d"):
        for m in body[key].get("by_model", []):
            if m["total_tokens"] > 0:
                names.add(m["model"])
    for raw in sorted(names):
        add(raw)
    # 前期間にだけ現れるモデルは、既存の割当をずらさないよう後から足す
    extra = set()
    for models in (body.get("by_day_models") or {}).values():
        for raw, v in models.items():
            if v["total_tokens"] > 0:
                extra.add(raw)
    for raw in sorted(extra):
        add(raw)
    return color_of


def _bar_rows(ms: list[dict], vkey: str, color_of: dict) -> str:
    """横棒の行を与えられた順で描く。長さと数値は vkey で決め、全行の
    最大値を基準に正規化する。

    棒の中にはモデル名を置き、数値は棒の外（右端のすぐ外）に置く。
    モデル名が棒の幅に収まらない場合は名前も棒のすぐ外に置き、その
    右に数値を続ける。正確な配置は JS が実測幅で行い、ここでの
    in/out は初期表示の目安。
    """
    max_v = max((m[vkey] for m in ms), default=0) or 1
    parts = ['<div class="rows">']
    for m in ms:
        name = display_name(m["model"])
        w = m[vkey] / max_v * 100
        color = color_of.get(name, "#666")
        cls = "in" if w >= 40 else "out"
        label = fmt_m(m[vkey]) if vkey == "total_tokens" else f"${m[vkey]:,.2f}"
        parts.append(
            f'<div class="row" data-legend-series="{m["model"]}">'
            f'<span class="rbar"><span class="rtrack">'
            f'<i style="width:{w:.1f}%;background:{color}"></i></span>'
            f'<span class="rname {cls}" style="left:{"6px" if cls == "in" else f"{w:.1f}%"}">{name}</span>'
            f'<span class="rvalue" style="left:{w:.1f}%">{label}</span></span></div>')
    parts.append("</div>")
    return "".join(parts)


def model_bars(window: dict, color_of: dict) -> str:
    """モデル別の横棒（題目＋中身。枠は呼び出し側が付ける）。ベンダの区切りを置かず、全モデルを同列に並べる。
    表示順は Claude → Codex → Other（グループ内は指標の降順）で、
    ベンダをまたいだ数値順の並び替えはしない。利用量／金額の
    2バリアントを指標切替で切り替える（円・折れ線と同じ方式、data-bars）。
    タイトルは「モデル別利用量／モデル別金額」。
    """
    variants = []
    has_any = False
    for key, vkey in (("tokens", "total_tokens"),
                      ("cost", "api_equivalent_cost_usd")):
        ms = []
        for group in GROUPS:
            ms.extend(sorted(models_of(window, group),
                             key=lambda m: -m[vkey]))
        if ms:
            has_any = True
        hidden = "" if key == "tokens" else " hidden"
        variants.append(f'<div data-bars="{key}"{hidden}>'
                        f'{_bar_rows(ms, vkey, color_of) if ms else ""}</div>')
    if not has_any:
        return ""
    return (f'<div class="pie-title">モデル別'
            f'<span data-total="tokens">利用量</span>'
            f'<span data-total="cost" hidden>金額</span></div>'
            f'{"".join(variants)}')


# 単価表は ai-usage-aggregator の app/prices.py と同一に保つ。API は
# カテゴリ別の金額を返さないため、カテゴリ別トークン数に単価を掛けて
# 寄与額を算出し、合計が API の換算額と一致するよう比例配分する。
PRICES = {
    "claude-opus-5-5": (4.00, 20.00, 0.20, 5.00),
    "claude-sonnet-5-5": (2.00, 10.00, 0.10, 2.50),
    "claude-haiku-5-5": (0.10, 0.50, 0.01, 0.125),
    "gpt-6.1-sol": (2.00, 10.00, 0.10, 2.50),
    "gpt-6.2-sol": (2.00, 10.00, 0.10, 2.50),
    "gpt-6-luna": (0.10, 0.50, 0.01, 0.125),
}
FALLBACK_MODEL = {"claude": "claude-sonnet-5-5", "gpt": "gpt-6.1-sol",
                  "codex": "gpt-6.1-sol"}
# カテゴリの並び・色はレポート全体で共通（凡例は単価グラフブロックの
# 題目の直下に一度だけ置く）
CATS = (("cache_read", "キャッシュ読", "#9aa5b1"),
        ("cache_write", "キャッシュ書", "#f59e0b"),
        ("input", "入力", "#2563eb"),
        ("output", "出力", "#dc2626"))
_CAT_KEY = {"cache_read": "cache_read_tokens",
            "cache_write": "cache_write_tokens",
            "input": "input_tokens", "output": "output_tokens"}
_CAT_RATE_IDX = {"input": 0, "output": 1, "cache_read": 2, "cache_write": 3}


def _rates(model: str) -> tuple:
    """app/prices.py の lookup_with_source と同じ解決（完全一致→最長前方
    一致→ファミリー代替）。"""
    if model in PRICES:
        return PRICES[model]
    best = None
    for key in PRICES:
        if model.startswith(key) and (best is None or len(key) > len(best)):
            best = key
    if best is not None:
        return PRICES[best]
    for prefix, fb in FALLBACK_MODEL.items():
        if model.startswith(prefix):
            return PRICES[fb]
    return PRICES["claude-sonnet-5-5"]


def _fmt_eff(v: float) -> str:
    return f"${v:.3f}" if v < 1 else f"${v:.2f}"


def _fmt_contrib(v: float) -> str:
    return f"${v:.3f}" if v >= 0.01 else f"${v:.4f}"


def _legend_item(key: str, color: str, label: str, extra: str = "") -> str:
    """凡例の1項目（複数選択のボタン）。押すたびに選択へ加わり、外れる。
    選択の反映は SORT_SCRIPT の applyLegend が行う。"""
    return (f'<button type="button" class="legend-item" '
            f'data-legend-item="{key}" aria-pressed="false">'
            f'<span class="legend-check" aria-hidden="true"></span>'
            f'<i style="background:{color}"></i><span>{label}</span>{extra}</button>')


def _legend_clear(label: str = "すべて表示") -> str:
    return (f'<button type="button" class="legend-clear" '
            f'data-legend-clear hidden>{label}</button>')


def unit_price_chart(window: dict, color_of: dict,
                     scope: str = "unitprice") -> str:
    """モデル別単価グラフ。実効単価（$/1Mトークン）の安い順に並べ、
    行を開くとカテゴリ別の単価寄与が見える二段構え。単価は金額ベース
    固定で、利用量／金額の指標切替の対象外。"""
    items = []
    for m in window.get("by_model", []):
        total = m["total_tokens"]
        if total <= 0:
            continue
        toks = {cid: m.get(_CAT_KEY[cid], 0) for cid, _n, _c in CATS}
        if not any(toks.values()):
            continue
        r = _rates(m["model"])
        raw = {cid: toks[cid] * r[_CAT_RATE_IDX[cid]] / 1e6
               for cid, _n, _c in CATS}
        s = sum(raw.values())
        scale = m["api_equivalent_cost_usd"] / s if s > 0 else 0.0
        contrib = {cid: raw[cid] * scale / total * 1e6
                   for cid, _n, _c in CATS}
        items.append({"name": display_name(m["model"]),
                      "eff": m["api_equivalent_cost_usd"] / total * 1e6,
                      "contrib": contrib})
    if not items:
        return ""
    items.sort(key=lambda x: x["eff"])
    mx = max(i["eff"] for i in items) or 1
    legend = "".join(_legend_item(cid, c, n) for cid, n, c in CATS)
    parts = [f'<div class="chart seg" data-key="unitprice" '
             f'data-legend-root="{scope}">'
             '<span class="drag-handle">⠿</span>'
             '<div class="pie-title">モデル別単価（$/1M）</div>'
             f'<div class="cat-legend">{legend}{_legend_clear()}</div>'
             '<div data-uprice>']
    for it in items:
        w = it["eff"] / mx * 100
        color = color_of.get(it["name"], "#666")
        cls = "in" if w >= 40 else "out"
        cmax = max(it["contrib"].values()) or 1
        drows = []
        for cid, _n, ccol in CATS:
            cw = it["contrib"][cid] / cmax * 100
            val = _fmt_contrib(it["contrib"][cid])
            if cw >= 18:
                lab = f'<span class="up-dval in" style="left:6px">{val}</span>'
            else:
                lab = (f'<span class="up-dval out" '
                       f'style="left:calc({cw:.1f}% + 6px)">{val}</span>')
            drows.append(
                f'<div class="up-drow" data-legend-series="{cid}">'
                f'<span class="up-chip" style="background:{ccol}"></span>'
                f'<span class="up-track">'
                f'<i style="width:{cw:.1f}%;background:{ccol}"></i>{lab}'
                f'</span></div>')
        parts.append(
            f'<div class="up-item"><div class="row up-head"><span class="rbar">'
            f'<span class="rtrack">'
            f'<i style="width:{w:.1f}%;background:{color}"></i></span>'
            f'<span class="rname {cls}" '
            f'style="left:{"6px" if cls == "in" else f"{w:.1f}%"}">'
            f'{it["name"]}</span>'
            f'<span class="rvalue" style="left:{w:.1f}%">'
            f'{_fmt_eff(it["eff"])}</span>'
            f'<span class="up-chev">›</span></span></div>'
            f'<div class="up-detail">{"".join(drows)}</div></div>')
    parts.append("</div></div>")
    return "".join(parts)


# 積み上げ面の帯は、大きな面同士の色差を抑えるため、棒・円の階調
# パレットとは別に、明度を落とした深い色調のペアを使う（2026-11-26
# ユーザ決定「案2」）。Claude は暖色系、Codex は寒色系。
BAND_COLORS = {"Claude": "#c24b42", "Codex": "#3f66b3", "Other": "#707070"}
LINE_SERIES = (("Claude", "Claude", BAND_COLORS["Claude"]),
               ("Codex", "Codex", BAND_COLORS["Codex"]),
               ("Other", "Other", BAND_COLORS["Other"]))


def line_chart(window: dict) -> str:
    """日次推移の積み上げ面グラフ（範囲内の累積、Claude / Codex）。

    週次・月次の各パネルに置く。横軸は日付、縦軸は選択中の指標で、
    指標ごとに正規化した SVG を2枚重ねて切替える（data-line）。
    値は範囲の最も古い日から日次実測を累積した合計で、右端が期間の
    合計になる。帯は下から Claude、Codex の順に積み上げる。上端が
    そのまま合計なので、合計の線は重ねない（UI 原則14）。
    凡例は行として置かず、帯の中に色チップ・製品名・累積の最終値を
    書く。ラベルは常にグラフの内部に置き、帯に収まらない場合は
    グラフ内部へはみ出す方向にずらす。注記のために描画エリアを
    狭めることはしない。ベンダ別内訳は by_day の vendors から作る。
    vendors が無い場合は全体を1つの帯として描く。
    """
    days = window.get("by_day") or []
    if not days:
        return ""
    W, H = 600.0, 168.0
    x0, x_right, y_top, y_base = 4.0, 596.0, 16.0, 138.0
    n = len(days)
    has_vendors = any(d.get("vendors") for d in days)

    def vend(d: dict, name: str, vkey: str):
        v = (d.get("vendors") or {}).get(name)
        return v[vkey] if v else 0

    blocks = []
    for key, vkey, fmt in (("tokens", "total_tokens", fmt_m),
                           ("cost", "api_equivalent_cost_usd",
                            lambda v: f"${v:,.2f}")):
        cum = {"Claude": [], "Codex": [], "Other": [], "Total": []}
        run = dict.fromkeys(cum, 0)
        for d in days:
            for name in ("Claude", "Codex", "Other"):
                run[name] += vend(d, name, vkey)
            run["Total"] += d[vkey]
            cum["Claude"].append(run["Claude"])
            cum["Codex"].append(run["Claude"] + run["Codex"])
            cum["Other"].append(run["Claude"] + run["Codex"] + run["Other"])
            cum["Total"].append(run["Total"])
        maxv = max(cum["Total"]) or 1
        scale = (y_base - y_top) / maxv

        bands = []  # (name, label, color, top_cum, bottom_cum, final_value)
        if has_vendors:
            prev = None
            for name, label, color in LINE_SERIES:
                top = cum[name]
                if not any(vend(d, name, vkey) for d in days):
                    prev = top
                    continue
                bands.append((name, label, color, top, prev,
                              top[-1] - (prev[-1] if prev else 0)))
                prev = top
        else:
            bands.append(("Total", "トータル", BAND_COLORS["Other"],
                          cum["Total"], None, cum["Total"][-1]))

        # ラベル配置: 帯の厚みと見積り幅で内側／外側を決める
        def est_w(text: str) -> float:
            return 14.0 + len(text) * 8.1

        px1 = x_right

        def xs(i: int) -> float:
            return x0 + (px1 - x0) * (i / (n - 1) if n > 1 else 0.5)

        def pts_of(c: list) -> list:
            return [(xs(i), y_base - v * scale) for i, v in enumerate(c)]

        def area_path(top: list, bottom: list | None) -> str:
            fwd = " ".join(f"L {x:.1f},{y:.1f}" for x, y in top)
            if bottom is None:
                return (f"M {top[0][0]:.1f},{y_base:.1f} {fwd} "
                        f"L {top[-1][0]:.1f},{y_base:.1f} Z")
            back = " ".join(f"L {x:.1f},{y:.1f}" for x, y in reversed(bottom))
            return f"M {top[0][0]:.1f},{top[0][1]:.1f} {fwd} {back} Z"

        def interp_y(pts: list, x: float) -> float:
            """折れ線上の x における y（線形補間）。"""
            if x <= pts[0][0]:
                return pts[0][1]
            for (ax, ay), (bx, by) in zip(pts, pts[1:]):
                if x <= bx:
                    return ay if bx == ax else ay + (by - ay) * (x - ax) / (bx - ax)
            return pts[-1][1]

        # ラベルは常にグラフの内部に置く（注記のために描画エリアを
        # 狭めない）。基本は帯の中心に置き、帯の上端が左へ向かって
        # 下がる分でラベルの左上隅が帯の上へ出る場合は、その分だけ
        # 下へずらす（はみ出す方向はグラフ内部＝隣の帯側）。
        label_cy = {}
        for name, label, _c, top, bottom, final in bands:
            text = f"{label} {fmt(final)}"
            t_y = y_base - top[-1] * scale
            b_y = y_base - (bottom[-1] * scale if bottom else 0.0)
            top_at_left = interp_y(pts_of(top), x_right - 8 - est_w(text))
            cy = max((t_y + b_y) / 2, top_at_left + 11.0)
            label_cy[name] = min(cy, y_base - 11.0)

        # ラベル同士が近すぎる場合は、下の帯のラベルを下へ逃がして
        # 17px の間隔を確保する（逃がし切れない場合だけ上のを上げる）。
        names = [b[0] for b in bands]
        for i in range(1, len(names)):
            upper, lower = names[i], names[i - 1]
            if label_cy[upper] > label_cy[lower] - 17.0:
                label_cy[lower] = min(y_base - 11.0, label_cy[upper] + 17.0)
            if label_cy[upper] > label_cy[lower] - 17.0:
                label_cy[upper] = label_cy[lower] - 17.0

        shapes = ""
        for _name, _label, color, top, bottom, _final in bands:
            shapes += (f'<path d="{area_path(pts_of(top), pts_of(bottom) if bottom else None)}" '
                       f'fill="{color}"/>')
        for name, label, color, top, bottom, final in bands:
            t_y = y_base - top[-1] * scale
            b_y = y_base - (bottom[-1] * scale if bottom else 0.0)
            cy = label_cy[name]
            text = f"{label} {fmt(final)}"
            gx = x_right - 8 - est_w(text)
            shapes += (
                f'<rect x="{gx:.1f}" y="{cy - 5:.1f}" width="10" height="10" '
                f'fill="{color}" stroke="#fff" stroke-width="1.5"/>'
                f'<text class="alabel" x="{gx + 14:.1f}" y="{cy + 5:.1f}">{text}</text>')
        idx = sorted({0, (n - 1) // 2, n - 1})
        xlabels = "".join(
            f'<text x="{xs(i):.1f}" y="156" font-size="10" fill="currentColor" '
            f'text-anchor="{"start" if i == 0 else "end" if i == n - 1 else "middle"}">'
            f'{days[i]["date"][5:]}</text>' for i in idx)
        hidden = "" if key == "tokens" else " hidden"
        blocks.append(
            f'<div data-line="{key}"{hidden}>'
            f'<svg viewBox="0 0 {W:.0f} {H:.0f}" role="img" aria-label="日次推移" '
            f'style="width:100%;height:auto;display:block">'
            f'<line x1="{x0}" y1="{y_top}" x2="{px1}" y2="{y_top}" stroke="currentColor" stroke-opacity="0.15"/>'
            f'<line x1="{x0}" y1="{y_base}" x2="{px1}" y2="{y_base}" stroke="currentColor" stroke-opacity="0.3"/>'
            f'<text x="{x0}" y="11" font-size="10" fill="currentColor">{fmt(maxv)}</text>'
            f'{shapes}{xlabels}</svg></div>')
    return (f'<div class="chart seg" data-key="daily"><span class="drag-handle">⠿</span>'
            f'<div class="pie-title">日次推移'
            f'（<span data-total="tokens">利用量</span>'
            f'<span data-total="cost" hidden>金額</span>）</div>'
            f'{"".join(blocks)}</div>')


def _nice_max(v: float) -> float:
    if v <= 0:
        return 1.0
    p = 10 ** math.floor(math.log10(v))
    n = v / p
    s = 1 if n <= 1 else 2 if n <= 2 else 2.5 if n <= 2.5 else 5 if n <= 5 else 10
    return s * p


def _fmt_axis(v: float, vkey: str) -> str:
    if vkey == "api_equivalent_cost_usd":
        return f"${v:,.0f}"
    if v >= 1e9:
        return f"{v / 1e9:.1f}".rstrip("0").rstrip(".") + "B"
    if v >= 1e6:
        return f"{v / 1e6:.0f}M"
    if v >= 1e3:
        return f"{v / 1e3:.0f}K"
    return f"{v:.0f}"


def trend_series(body: dict) -> list[dict]:
    """モデル別推移の系列一覧（全パネル共通の選択肢）。

    先頭にトータル（全体、続いてベンダ別）、その後に個別モデルを
    Claude → Codex → Other の順（グループ内は60日間の利用量降順）に
    並べる。トータルの色は積み上げ面の帯色、モデルは棒・円と同じ割当。
    """
    per_day = body.get("by_day_models") or {}
    if not per_day:
        return []
    present = {raw for models in per_day.values() for raw, v in models.items()
               if v["total_tokens"] > 0}
    if not present:
        return []
    series = [{"id": "__all__", "name": "トータル", "color": BAND_COLORS["Other"]}]
    for fam in GROUPS:
        if any(group_of(r) == fam for r in present):
            series.append({"id": f"__{fam.lower()}__", "name": f"{fam} トータル",
                           "color": BAND_COLORS[fam]})
    tot60: dict[str, int] = {}
    for models in per_day.values():
        for raw, v in models.items():
            tot60[raw] = tot60.get(raw, 0) + v["total_tokens"]
    color_of = assign_colors(body)
    for group in GROUPS:
        ms = sorted((r for r in present if group_of(r) == group),
                    key=lambda r: -tot60.get(r, 0))
        for raw in ms:
            series.append({"id": raw, "name": display_name(raw),
                           "color": color_of.get(display_name(raw), "#666")})
    return series


def _trend_values(per_day: dict, dates: list, sel_id: str, vkey: str) -> list:
    out = []
    for d in dates:
        models = per_day.get(d, {})
        if sel_id == "__all__":
            out.append(sum(v[vkey] for v in models.values()))
        elif sel_id.startswith("__"):
            fam = sel_id.strip("_").capitalize()
            out.append(sum(v[vkey] for m, v in models.items()
                           if group_of(m) == fam))
        else:
            v = models.get(sel_id)
            out.append(v[vkey] if v else 0)
    return out


def trend_chart(body: dict, window: dict, series: list[dict], bars: str = "") -> str:
    """モデル別推移の折れ線グラフ（前週／前月との比較）。

    ブロック内のチップ（横スクロール）は複数選択の凡例で、選んだ系列
    だけを濃くし、縦軸も選んだ系列に合わせて引き直す（JS の
    layoutTrend）。既定はトータルのみ。実線が当期間、破線が前期間
    （同じ日数だけ前）。指標ごとの SVG に全系列を重ねて描く
    （data-tsvg）。前期間に実測が無い系列は破線を描かない。
    bars は折れ線の下に続けて置く、期間合計のモデル別の横棒。
    """
    per_day = body.get("by_day_models") or {}
    cur_dates = [d["date"] for d in window.get("by_day") or []]
    if not per_day or not series or not cur_dates:
        return ""
    from datetime import date as _date
    n = len(cur_dates)
    start = _date.fromisoformat(cur_dates[0])
    prev_dates = [(start - timedelta(days=n - i)).isoformat() for i in range(n)]
    W, H, L, R, T, B = 620.0, 232.0, 52.0, 10.0, 8.0, 24.0
    iw, ih = W - L - R, H - T - B

    def X(i: int) -> float:
        return L + (iw / 2 if n == 1 else i * iw / (n - 1))

    def svg(vkey: str) -> str:
        data = [(sel,
                 _trend_values(per_day, cur_dates, sel["id"], vkey),
                 _trend_values(per_day, prev_dates, sel["id"], vkey))
                for sel in series]
        _sel, total_cur, total_prev = data[0]
        vmax = _nice_max(max(total_cur +
                             (total_prev if any(v > 0 for v in total_prev)
                              else [])) or 0)

        def Y(v: float) -> float:
            return T + ih - (v / vmax) * ih

        def path(vals: list) -> str:
            return "M " + " L ".join(f"{X(i):.1f},{Y(v):.1f}"
                                     for i, v in enumerate(vals))

        parts = [f'<svg viewBox="0 0 {W:.0f} {H:.0f}" role="img" '
                 f'aria-label="モデル別推移" style="width:100%;height:auto;display:block" '
                 f'data-tchart="{vkey}" data-tn="{n}">']
        for s in range(5):
            v = vmax * s / 4
            y = Y(v)
            parts.append(f'<line data-tgrid="{s}" x1="{L}" y1="{y:.1f}" x2="{W - R}" y2="{y:.1f}" '
                         f'stroke="currentColor" stroke-opacity="0.12"/>')
            parts.append(f'<text data-taxis="{s}" x="{L - 6}" y="{y + 3:.1f}" font-size="10" '
                         f'fill="currentColor" text-anchor="end">{_fmt_axis(v, vkey)}</text>')
        parts.append(f'<line x1="{L}" y1="{T + ih}" x2="{W - R}" y2="{T + ih}" '
                     f'stroke="currentColor" stroke-opacity="0.3"/>')
        step = 1 if n <= 7 else 5
        for i, d in enumerate(cur_dates):
            if i % step == 0 or i == n - 1:
                parts.append(f'<text x="{X(i):.1f}" y="{H - 8}" font-size="10" '
                             f'fill="currentColor" text-anchor="middle">{d[5:]}</text>')
        for sel, cur, prev in data:
            prev_has = any(v > 0 for v in prev)
            on = ' class="legend-on"' if sel["id"] == "__all__" else ""
            parts.append(
                f'<g data-legend-series="{sel["id"]}"{on} '
                f'data-cur="{','.join(str(v)[:-2] if str(v).endswith(".0") else str(v) for v in cur)}" '
                f'data-prev="{','.join(str(v)[:-2] if str(v).endswith(".0") else str(v) for v in prev)}">'
                + (f'<path data-tpath="prev" d="{path(prev)}" fill="none" '
                   f'stroke="{sel["color"]}" stroke-width="2" '
                   f'stroke-dasharray="5 4" opacity="0.55"/>' if prev_has else "")
                + f'<path data-tpath="cur" d="{path(cur)}" fill="none" '
                  f'stroke="{sel["color"]}" stroke-width="2.5"/>'
                  f'<circle cx="{X(n - 1):.1f}" cy="{Y(cur[-1]):.1f}" r="3.5" '
                  f'fill="{sel["color"]}"/></g>')
        parts.append("</svg>")
        return "".join(parts)

    chips = "".join(
        f'<button type="button" data-tchip="{s["id"]}" '
        f'data-legend-item="{s["id"]}"'
        + (' class="active sel" aria-pressed="true"' if s["id"] == "__all__"
           else ' aria-pressed="false"')
        + f'><span class="legend-check" aria-hidden="true">'
          f'{"✓" if s["id"] == "__all__" else ""}</span>'
          f'<span class="dot" style="background:{s["color"]}"></span>{s["name"]}</button>'
        for s in series)
    variants = [
        f'<div data-tsvg="{key}"{"" if key == "tokens" else " hidden"}>'
        f'{svg(vkey)}</div>'
        for key, vkey in (("tokens", "total_tokens"),
                          ("cost", "api_equivalent_cost_usd"))]
    return (f'<div class="chart seg has-legend-selection" data-key="trend" '
            f'data-legend-root="trend" data-legend-default="__all__">'
            f'<span class="drag-handle">⠿</span>'
            f'<div class="pie-title">モデル別推移'
            f'（<span data-total="tokens">利用量</span>'
            f'<span data-total="cost" hidden>金額</span>）</div>'
            f'<div class="trend-legend-row"><div class="model-scroll">{chips}</div>'
            f'{_legend_clear("トータルに戻す")}</div>'
            f'{"".join(variants)}'
            f'<div data-tdetail style="margin-top:10px">{bars}</div></div>')


SORT_SCRIPT = """<script>
function placeLabels(row, pct) {
  var track = row.querySelector('.rtrack');
  var name = row.querySelector('.rname');
  var val = row.querySelector('.rvalue');
  if (!track || !name || !val || !track.clientWidth) return;
  var fillW = track.clientWidth * pct / 100;
  var nameW = name.offsetWidth;
  if (nameW + 12 <= fillW) {
    name.className = 'rname in';
    name.style.left = '6px';
    val.style.left = (fillW + 6) + 'px';
  } else {
    name.className = 'rname out';
    name.style.left = (fillW + 6) + 'px';
    val.style.left = (fillW + 6 + nameW + 8) + 'px';
  }
}
function relayoutBars() {
  document.querySelectorAll('[data-bars] .row, [data-uprice] .row').forEach(function (r) {
    var fill = r.querySelector('.rtrack i');
    var pct = parseFloat((fill.style.width || '0').replace('%', '')) || 0;
    placeLabels(r, pct);
  });
}
window.addEventListener('resize', relayoutBars);
var curMetric = 'tokens';
// 凡例の複数選択（案B）。押すたびに選択へ加わり、選ばれていない系列は
// 薄くなる。選択はグラフの範囲（data-legend-root）ごとに持ち、同じ範囲の
// グラフ（利用量／金額、カスタムの複製、週次・月次の推移）で共有する。
// 推移だけは既定がトータルのみで、解除も既定へ戻す。
var legendSel = { trend: ['__all__'] };
function legendDefault(root) {
  var d = root.getAttribute('data-legend-default');
  return d ? [d] : [];
}
function niceMaxJs(v) {
  if (!(v > 0)) return 1;
  var p = Math.pow(10, Math.floor(Math.log10(v)));
  var n = v / p;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * p;
}
function fmtAxisJs(v, vkey) {
  if (vkey === 'api_equivalent_cost_usd') return '$' + Math.round(v).toLocaleString('en-US');
  function trim(x) { return x.toFixed(1).replace(/0+$/, '').replace(/\\.$/, ''); }
  if (v >= 1e9) return trim(v / 1e9) + 'B';
  if (v >= 1e6) return Math.round(v / 1e6) + 'M';
  if (v >= 1e3) return Math.round(v / 1e3) + 'K';
  return String(Math.round(v));
}
// 推移の縦軸を選んだ系列に合わせ直す。系列の値は data-cur / data-prev に
// 持たせてある。描画領域は TREND_BOX（620x232、余白 52/10/8/24）と同一
function layoutTrend(root, sel) {
  root.querySelectorAll('[data-tchart]').forEach(function (svg) {
    var groups = Array.prototype.slice.call(svg.querySelectorAll('[data-cur]'));
    var vals = groups.map(function (g) {
      return {
        g: g,
        on: sel.indexOf(g.getAttribute('data-legend-series')) >= 0,
        cur: g.getAttribute('data-cur').split(',').map(Number),
        prev: g.getAttribute('data-prev').split(',').map(Number)
      };
    });
    var max = 0;
    vals.forEach(function (s) {
      if (!s.on) return;
      s.cur.forEach(function (v) { if (v > max) max = v; });
      if (s.prev.some(function (v) { return v > 0; })) {
        s.prev.forEach(function (v) { if (v > max) max = v; });
      }
    });
    var vmax = niceMaxJs(max);
    var n = Number(svg.getAttribute('data-tn'));
    var iw = 620 - 52 - 10, ih = 232 - 8 - 24;
    function X(i) { return 52 + (n === 1 ? iw / 2 : i * iw / (n - 1)); }
    function Y(v) { return 8 + ih - v / vmax * ih; }
    function path(list) {
      return 'M ' + list.map(function (v, i) {
        return X(i).toFixed(1) + ',' + Y(v).toFixed(1);
      }).join(' L ');
    }
    vals.forEach(function (s) {
      var cur = s.g.querySelector('[data-tpath="cur"]');
      var prev = s.g.querySelector('[data-tpath="prev"]');
      var dot = s.g.querySelector('circle');
      if (cur) cur.setAttribute('d', path(s.cur));
      if (prev) prev.setAttribute('d', path(s.prev));
      if (dot) dot.setAttribute('cy', Y(s.cur[s.cur.length - 1]).toFixed(1));
    });
    svg.querySelectorAll('[data-taxis]').forEach(function (t) {
      var s = Number(t.getAttribute('data-taxis'));
      t.textContent = fmtAxisJs(vmax * s / 4, svg.getAttribute('data-tchart'));
      t.setAttribute('y', (Y(vmax * s / 4) + 3).toFixed(1));
    });
    svg.querySelectorAll('[data-tgrid]').forEach(function (l) {
      var s = Number(l.getAttribute('data-tgrid'));
      l.setAttribute('y1', Y(vmax * s / 4).toFixed(1));
      l.setAttribute('y2', Y(vmax * s / 4).toFixed(1));
    });
  });
}
function applyLegend() {
  document.querySelectorAll('[data-legend-root]').forEach(function (root) {
    var scope = root.getAttribute('data-legend-root');
    var sel = legendSel[scope] || [];
    root.classList.toggle('has-legend-selection', sel.length > 0);
    root.querySelectorAll('[data-legend-item]').forEach(function (b) {
      var on = sel.indexOf(b.getAttribute('data-legend-item')) >= 0;
      b.classList.toggle('sel', on);
      b.classList.toggle('active', on);
      b.classList.toggle('dim', sel.length > 0 && !on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
      var check = b.querySelector('.legend-check');
      if (check) check.textContent = on ? '\u2713' : '';
    });
    root.querySelectorAll('[data-legend-series]').forEach(function (el) {
      el.classList.toggle('legend-on',
        sel.indexOf(el.getAttribute('data-legend-series')) >= 0);
    });
    var def = legendDefault(root);
    var isDefault = sel.length === def.length &&
      def.every(function (k) { return sel.indexOf(k) >= 0; });
    root.querySelectorAll('[data-legend-clear]').forEach(function (b) {
      b.hidden = isDefault;
    });
    if (scope === 'trend') layoutTrend(root, sel);
  });
}
function showTrend() {
  document.querySelectorAll('[data-tsvg]').forEach(function (el) {
    el.hidden = el.getAttribute('data-tsvg') !== curMetric;
  });
  applyLegend();
}
function showMetric() {
  document.querySelectorAll('[data-metric]').forEach(function (b) {
    b.classList.toggle('active', b.getAttribute('data-metric') === curMetric);
  });
  ['pie', 'line', 'total', 'bars'].forEach(function (name) {
    document.querySelectorAll('[data-' + name + ']').forEach(function (el) {
      el.hidden = el.getAttribute('data-' + name) !== curMetric;
    });
  });
  showTrend();
  relayoutBars();
}
// グラフ部分を差し替えても効くよう、イベントは document で一度だけ受ける
document.addEventListener('change', function (e) {
  if (e.target.name === 'period') relayoutBars();
});
document.addEventListener('click', function (e) {
  var clear = e.target.closest('[data-legend-clear]');
  if (clear) {
    var croot = clear.closest('[data-legend-root]');
    legendSel[croot.getAttribute('data-legend-root')] = legendDefault(croot);
    applyLegend();
    return;
  }
  var item = e.target.closest('[data-legend-item]');
  if (item) {
    var root = item.closest('[data-legend-root]');
    var scope = root.getAttribute('data-legend-root');
    var key = item.getAttribute('data-legend-item');
    var sel = legendSel[scope] || (legendSel[scope] = []);
    var i = sel.indexOf(key);
    if (i >= 0) sel.splice(i, 1); else sel.push(key);
    applyLegend();
    return;
  }
  var btn = e.target.closest('[data-metric]');
  if (btn) {
    curMetric = btn.getAttribute('data-metric');
    showMetric();
    return;
  }
  var h = e.target.closest('.up-head');
  if (h) {
    var item = h.closest('.up-item');
    var was = item.classList.contains('open');
    h.closest('[data-uprice]').querySelectorAll('.up-item').forEach(function (x) {
      x.classList.remove('open');
    });
    if (!was) item.classList.add('open');
  }
});
(function () {
  var ORDER_KEY = 'usage-report-chart-order';
  function items(panel) {
    return Array.prototype.slice.call(panel.querySelectorAll(':scope > [data-key]'));
  }
  function applyOrderTo(panel, order) {
    var def = items(panel).map(function (el) { return el.getAttribute('data-key'); });
    var merged = order.filter(function (k) { return def.indexOf(k) >= 0; });
    def.forEach(function (k, i) {
      if (merged.indexOf(k) >= 0) return;
      var pos = 0;
      for (var j = i - 1; j >= 0; j--) {
        var p = merged.indexOf(def[j]);
        if (p >= 0) { pos = p + 1; break; }
      }
      merged.splice(pos, 0, k);
    });
    items(panel).sort(function (a, b) {
      return merged.indexOf(a.getAttribute('data-key')) - merged.indexOf(b.getAttribute('data-key'));
    }).forEach(function (el) { panel.appendChild(el); });
  }
  // グラフ部分を描いた直後に呼ぶ。並び順と選択中の表示を反映する
  window.applyReportState = function () {
    var saved = window.reportLayout ? window.reportLayout.chartOrder : null;
    if (!Array.isArray(saved) && !window.reportLayout) {
      try { saved = JSON.parse(localStorage.getItem(ORDER_KEY)); } catch (e) {}
    }
    if (Array.isArray(saved)) {
      document.querySelectorAll('.panel').forEach(function (p) { applyOrderTo(p, saved); });
    }
    // 新しいデータに無い系列の選択は外す。推移で何も残らなければ
    // トータルへ戻す
    Object.keys(legendSel).forEach(function (scope) {
      var roots = document.querySelectorAll(
        '[data-legend-root="' + scope + '"]');
      if (!roots.length) return;
      var keys = [];
      roots.forEach(function (root) {
        root.querySelectorAll('[data-legend-item]').forEach(function (b) {
          keys.push(b.getAttribute('data-legend-item'));
        });
      });
      legendSel[scope] = legendSel[scope].filter(function (k) {
        return keys.indexOf(k) >= 0;
      });
      if (scope === 'trend' && !legendSel[scope].length) {
        legendSel[scope] = ['__all__'];
      }
    });
    showMetric();
  };
  var drag = null;
  document.addEventListener('pointerdown', function (e) {
    var h = e.target.closest('.drag-handle');
    if (!h) return;
    e.preventDefault();
    var item = h.closest('[data-key]');
    var panel = item.parentElement;
    var rect = item.getBoundingClientRect();
    var slot = document.createElement('div');
    slot.className = 'drag-slot seg';
    slot.style.height = rect.height + 'px';
    panel.insertBefore(slot, item);
    item.classList.add('drag-float');
    item.style.width = rect.width + 'px';
    item.style.left = rect.left + 'px';
    item.style.top = rect.top + 'px';
    drag = { item: item, panel: panel, slot: slot, offsetY: e.clientY - rect.top };
  });
  document.addEventListener('pointermove', function (e) {
    if (!drag) return;
    e.preventDefault();
    drag.item.style.top = (e.clientY - drag.offsetY) + 'px';
    var sibs = items(drag.panel).filter(function (el) {
      return !el.classList.contains('drag-float');
    });
    var next = null;
    for (var i = 0; i < sibs.length; i++) {
      var r = sibs[i].getBoundingClientRect();
      if (e.clientY < r.top + r.height / 2) { next = sibs[i]; break; }
    }
    drag.panel.insertBefore(drag.slot, next);
  }, { passive: false });
  function finish() {
    if (!drag) return;
    var d = drag;
    drag = null;
    d.panel.insertBefore(d.item, d.slot);
    d.slot.remove();
    d.item.classList.remove('drag-float');
    d.item.style.width = d.item.style.left = d.item.style.top = '';
    var order = items(d.panel).map(function (el) { return el.getAttribute('data-key'); });
    if (window.saveReportLayout) {
      window.reportLayout = window.reportLayout || {};
      window.reportLayout.chartOrder = order;
      window.saveReportLayout({ chartOrder: order });
    } else {
      try { localStorage.setItem(ORDER_KEY, JSON.stringify(order)); } catch (e) {}
    }
    document.querySelectorAll('.panel').forEach(function (p) {
      if (p !== d.panel) applyOrderTo(p, order);
    });
  }
  document.addEventListener('pointerup', finish);
  document.addEventListener('pointercancel', finish);
  window.applyReportState();
})();
</script>"""


def pie_chart(window: dict, color_of: dict, value_key: str = "total_tokens",
              scope: str = "share") -> str:
    """利用割合の円グラフ（モデル別スライス＋凡例）。

    スライスは量の多い順ではなく、Claude → Codex → Other のグループ順に
    配置する（グループ内は value_key の降順）。
    value_key は "total_tokens"（利用量）か "api_equivalent_cost_usd"（金額）。
    スライス内には % ではなく値そのものを置き（割合10%以上のみ）、
    % は凡例側に小さく併記する（2026-12-02 ユーザー決定）。
    """
    ms = []
    for group in GROUPS:
        ms.extend(sorted(models_of(window, group), key=lambda m: -m[value_key]))
    total = sum(m[value_key] for m in ms) or 1
    cx, cy, r = 100.0, 100.0, 88.0
    angle = -90.0
    paths = []
    labels = []
    for m in ms:
        frac = m[value_key] / total
        sweep = frac * 360.0
        a0 = math.radians(angle)
        a1 = math.radians(angle + sweep)
        x0, y0 = cx + r * math.cos(a0), cy + r * math.sin(a0)
        x1, y1 = cx + r * math.cos(a1), cy + r * math.sin(a1)
        large = 1 if sweep > 180 else 0
        color = color_of.get(display_name(m["model"]), "#666")
        if frac >= 0.999:
            paths.append(f'<circle data-legend-series="{m["model"]}" cx="{cx}" cy="{cy}" r="{r}" fill="{color}"/>')
        else:
            paths.append(f'<path data-legend-series="{m["model"]}" d="M {cx} {cy} L {x0:.1f} {y0:.1f} A {r} {r} 0 {large} 1 {x1:.1f} {y1:.1f} Z" '
                         f'fill="{color}" stroke="#fff" stroke-width="1.5"/>')
        if frac >= 0.10:
            am = math.radians(angle + sweep / 2)
            lx, ly = cx + r * 0.62 * math.cos(am), cy + r * 0.62 * math.sin(am)
            val = (fmt_m(m[value_key]) if value_key == "total_tokens"
                   else f"${m[value_key]:,.2f}")
            labels.append(f'<text data-legend-series="{m["model"]}" x="{lx:.1f}" y="{ly:.1f}" font-size="12" font-weight="bold" '
                          f'fill="#fff" text-anchor="middle" dominant-baseline="central">'
                          f'{val}</text>')
        angle += sweep
    svg = (f'<svg viewBox="0 0 200 200" role="img" aria-label="利用割合" '
           f'style="width:min(200px,44vw);height:auto;flex:none">{"".join(paths)}{"".join(labels)}</svg>')

    legend = []
    for group in GROUPS:
        gms = [m for m in ms if group_of(m["model"]) == group]
        if not gms:
            continue
        legend.append(f'<div style="font-weight:bold;margin-top:4px">{group}</div>')
        for m in gms:
            name = display_name(m["model"])
            legend.append(_legend_item(
                m["model"], color_of.get(name, "#666"), name,
                f'<span class="pie-pct">{m[value_key] / total * 100:.1f}%</span>'))
    return (f'<div data-legend-root="{scope}" style="display:flex;gap:16px;align-items:flex-start;justify-content:center">{svg}'
            f'<div class="pie-legend" style="font-size:12px;line-height:1.35;min-width:0">{"".join(legend)}{_legend_clear()}</div></div>')


def fetch_collected_at() -> str | None:
    """ログの最終収集時刻（ISO8601）。API から直接取れないときは None。"""
    if not os.environ.get("AGGREGATOR_API_KEY"):
        return None
    try:
        return _http_get("/v1/admin/status")["collector"]["last_collect"]["at"]
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError) as err:
        print(f"最終収集時刻の取得に失敗: {type(err).__name__}", file=sys.stderr)
        return None


def as_of_line(collected_at: str | None, last_day: str) -> str:
    """データ時点の行。last_day はグラフの集計対象の末日。

    スマホで1行に収まるよう、年と説明は省く。
    """
    at = "時点不明"
    if collected_at:
        at = datetime.fromisoformat(collected_at).astimezone(JST).strftime("%m/%d %H:%M 時点")
    return f"<p>{at}（週次・月次は {last_day[5:].replace('-', '/')} まで）</p>"


def build_html(body: dict, today: datetime, collected_at: str | None = None) -> str:
    color_of = assign_colors(body)
    series = trend_series(body)
    panels = []
    for key, period_label, tab_id in (("last_7d", "週次", "weekly"),
                                      ("last_30d", "月次", "monthly")):
        w = body[key]
        parts = [f"<h2>{period_label}: {w['from']}〜{w['to']}</h2>"]
        bars = model_bars(w, color_of)
        tc = trend_chart(body, w, series, bars)
        if tc:
            parts.append(tc)
        elif bars:
            # 日別の実測が無く折れ線を描けないときは、横棒だけを単独で置く
            parts.append(f'<div class="chart seg" data-key="models">'
                         f'<span class="drag-handle">⠿</span>{bars}</div>')
        up = unit_price_chart(w, color_of, f"unitprice-{key}")
        if up:
            parts.append(up)
        lc = line_chart(w)
        if lc:
            parts.append(lc)
        parts.append(f'<div data-key="share" class="pie-group"><span class="drag-handle">⠿</span>'
                     f'<div class="chart seg" data-pie="tokens"><div class="pie-title">利用割合（利用量）</div>'
                     f'{pie_chart(w, color_of, "total_tokens", f"share-{key}")}</div>'
                     f'<div class="chart seg" data-pie="cost" hidden><div class="pie-title">利用割合（金額）</div>'
                     f'{pie_chart(w, color_of, "api_equivalent_cost_usd", f"share-{key}")}</div></div>')
        panels.append(f'<div class="panel panel-{tab_id}">{"".join(parts)}</div>')

    return f"""<!DOCTYPE html>
<html lang="ja"><head><meta charset="utf-8">
<title>AI利用量 {today.strftime('%Y-%m-%d')}</title>
<style>
:root{{color-scheme:light dark}}
body{{font-family:system-ui,-apple-system,"Hiragino Sans",sans-serif;max-width:960px;margin:12px auto;padding:0 16px;color:#1a1a1a;background:#fff;line-height:1.5}}
h1{{font-size:20px;margin:6px 0 2px}}
h2{{font-size:16px;margin:14px 0 4px}}
h3{{font-size:14px;margin:12px 0 4px}}
p{{margin:4px 0 8px}}
.tabs > input{{display:none}}
.tab-labels{{display:flex;gap:8px}}
.tab-labels label{{padding:6px 16px;border:1px solid #ccc;border-radius:999px;cursor:pointer;font-size:13px}}
.controls{{display:flex;justify-content:space-between;align-items:center;margin:12px 0}}
.metric-btns button{{padding:6px 16px;margin-left:6px;border:1px solid #ccc;border-radius:999px;background:#fff;cursor:pointer;font-size:13px;color:#1a1a1a}}
.metric-btns button.active{{background:#1a1a1a;color:#fff;border-color:#1a1a1a}}
.panel{{display:none}}
#tab-weekly:checked ~ .panel-weekly{{display:block}}
#tab-monthly:checked ~ .panel-monthly{{display:block}}
#tab-weekly:checked ~ .controls label[for='tab-weekly'],
#tab-monthly:checked ~ .controls label[for='tab-monthly']{{background:#1a1a1a;color:#fff;border-color:#1a1a1a}}
.chart{{border:1px solid #ddd;border-radius:8px;padding:10px 12px;background:#fff;position:relative}}
.pie-group{{position:relative}}
.pie-pct{{color:#888;font-size:11px;margin-left:6px}}
.drag-handle{{position:absolute;top:2px;right:4px;color:#aaa;cursor:grab;touch-action:none;user-select:none;-webkit-user-select:none;font-size:16px;line-height:1;padding:10px;z-index:2}}
.drag-slot{{border:1px dashed #bbb;border-radius:8px}}
.drag-float{{position:fixed;z-index:50;margin:0;opacity:.92;box-shadow:0 6px 24px rgba(0,0,0,.25);pointer-events:none}}
.trend-legend-row{{display:flex;align-items:flex-start;gap:6px}}
.trend-legend-row .model-scroll{{flex:1;min-width:0}}
.trend-legend-row .legend-clear{{flex:none;margin:2px 0 0}}
.model-scroll{{display:flex;gap:6px;overflow-x:auto;padding:2px 0 8px;scrollbar-width:none}}
.model-scroll::-webkit-scrollbar{{display:none}}
.model-scroll button{{display:inline-flex;align-items:center;gap:6px;flex:0 0 auto;padding:5px 12px;border:1px solid #ccc;border-radius:999px;background:#fff;cursor:pointer;font-size:12px;color:#1a1a1a}}
.model-scroll button .dot{{width:9px;height:9px;border-radius:50%}}
.model-scroll button.active{{background:#1a1a1a;color:#fff;border-color:#1a1a1a}}
.seg{{margin:8px 0}}
.pie-title{{font-weight:bold;font-size:13px;margin-bottom:6px;padding-right:24px}}
.cat-legend{{display:flex;gap:4px 8px;flex-wrap:wrap;align-items:center;font-size:12px;color:#444;margin:0 0 6px;padding-right:24px}}
.cat-legend i{{display:inline-block;width:10px;height:10px;border-radius:2px}}
.legend-item{{display:inline-flex;align-items:center;gap:6px;font:inherit;font-size:12px;cursor:pointer;border:1px solid transparent;background:transparent;color:inherit;border-radius:999px;padding:5px 9px;min-height:32px;-webkit-tap-highlight-color:transparent;touch-action:manipulation;text-align:left}}
.legend-item i{{width:10px;height:10px;border-radius:2px;flex:none}}
.legend-check{{width:12px;text-align:center;font-weight:700;flex:none}}
.legend-item.sel{{border-color:currentColor;font-weight:700}}
.legend-item.dim{{opacity:.38}}
.legend-clear{{font:inherit;font-size:12px;cursor:pointer;border:1px solid #ccc;background:transparent;color:inherit;border-radius:999px;padding:5px 12px;min-height:32px;margin-left:auto}}
.legend-clear[hidden]{{display:none}}
.pie-legend .legend-item{{display:flex;width:100%;white-space:nowrap}}
.pie-legend .legend-item>span:nth-child(3){{overflow:hidden;text-overflow:ellipsis}}
.pie-legend .legend-clear{{margin:6px 0 0}}
.model-scroll button .legend-check{{width:12px}}
.model-scroll button.dim{{opacity:.55}}
[data-legend-series]{{transition:opacity .25s ease}}
.has-legend-selection [data-legend-series]:not(.legend-on){{opacity:.12!important}}
.legend-item:focus-visible,.legend-clear:focus-visible,.model-scroll button:focus-visible{{outline:2px solid #b45309;outline-offset:2px}}
@media (hover:hover){{.legend-item:hover{{border-color:#c9c2ba}}.legend-item.sel:hover{{border-color:currentColor}}}}
@media (prefers-reduced-motion:reduce){{[data-legend-series]{{transition:none}}}}
.up-head{{cursor:pointer}}
[data-uprice] .rtrack{{right:84px}}
.up-chev{{position:absolute;top:0;right:2px;height:16px;display:flex;align-items:center;color:#999;font-size:14px;transition:transform .15s}}
.up-item.open .up-chev{{transform:rotate(90deg)}}
.up-detail{{display:none;padding:2px 0 4px 10px}}
.up-item.open .up-detail{{display:block}}
.up-drow{{display:flex;align-items:center;gap:7px;margin:5px 0}}
.up-chip{{width:10px;height:10px;border-radius:2px;flex:none}}
.up-track{{flex:1;height:16px;background:#eee;border-radius:2px;position:relative;display:block}}
.up-track i{{position:absolute;left:0;top:0;height:16px;border-radius:2px}}
.up-dval{{position:absolute;top:50%;transform:translateY(-50%);font-size:11px;font-weight:600;white-space:nowrap}}
.up-dval.in{{color:#fff}}
.up-dval.out{{color:#1a1a1a}}
.lleg{{display:flex;gap:14px;font-size:11px;margin:0 0 4px}}
.lleg-i{{display:inline-flex;align-items:center;gap:5px}}
.lleg-s{{display:inline-block;width:14px;height:3px;border-radius:2px}}
.alabel{{font-size:14px;font-weight:bold;fill:#fff}}
.row{{display:block;margin:5px 0;font-size:12px}}
.rbar{{position:relative;height:16px;display:block}}
.rtrack{{position:absolute;left:0;right:68px;top:0;height:16px}}
.rtrack i{{position:absolute;left:0;top:0;height:16px}}
.rname{{position:absolute;top:0;height:16px;display:flex;align-items:center;white-space:nowrap;font-weight:600}}
.rname.in{{color:#fff}}
.rname.out{{color:#1a1a1a}}
.rvalue{{position:absolute;top:0;height:16px;display:flex;align-items:center;white-space:nowrap}}
@media (max-width:560px){{
body{{padding:0 8px}}
.row{{font-size:11px}}
.rbar{{height:14px}}
.rtrack{{right:58px;height:14px}}
.rtrack i{{height:14px}}
.rname{{height:14px}}
.rvalue{{height:14px;font-size:11px}}
.chart{{padding:8px}}
[data-uprice] .rtrack{{right:74px}}
.up-chev{{height:14px}}
.tab-labels label{{padding:5px 12px}}
.metric-btns button{{padding:5px 12px}}
}}
@media (prefers-color-scheme:dark){{
body{{background:#121212;color:#e8e8e8}}
.chart{{background:#1e1e1e;border-color:#333}}
.tab-labels label{{background:#1e1e1e;border-color:#555;color:#e8e8e8}}
#tab-weekly:checked ~ .controls label[for='tab-weekly'],
#tab-monthly:checked ~ .controls label[for='tab-monthly']{{background:#fff;color:#000;border-color:#fff}}
.metric-btns button{{background:#1e1e1e;border-color:#555;color:#e8e8e8}}
.metric-btns button.active{{background:#fff;color:#000;border-color:#fff}}
.model-scroll button{{background:#1e1e1e;border-color:#555;color:#e8e8e8}}
.model-scroll button.active{{background:#fff;color:#000;border-color:#fff}}
.drag-slot{{border-color:#444}}
.cat-legend{{color:#bbb}}
.legend-clear{{border-color:#555}}
.legend-item:focus-visible,.legend-clear:focus-visible,.model-scroll button:focus-visible{{outline-color:#f59e0b}}
.up-track{{background:#333}}
.up-dval.out{{color:#e8e8e8}}
.rname.out{{color:#e8e8e8}}
.pie-pct{{color:#aaa}}
}}
</style>
</head><body>
<h1>AI利用量</h1>
<p>金額は API 換算の参考値。</p>
{as_of_line(collected_at, body['last_30d']['to'])}
<div class="tabs">
<input type="radio" name="period" id="tab-weekly" checked>
<input type="radio" name="period" id="tab-monthly">
<div class="controls">
<div class="tab-labels"><label for="tab-weekly">週次</label><label for="tab-monthly">月次</label></div>
<div class="metric-btns"><button type="button" data-metric="tokens" class="active">利用量</button><button type="button" data-metric="cost">金額</button></div>
</div>
{''.join(panels)}
</div>
{SORT_SCRIPT}
</body></html>"""


def main() -> int:
    parser = argparse.ArgumentParser(description="AI利用量レポート生成")
    parser.add_argument("--out", default=str(BASE / "reports"),
                        help="出力先ディレクトリ")
    parser.add_argument("--date", default=None,
                        help="日次テーブルの対象日 YYYY-MM-DD（既定は JST 12:00 前は前日、以降は当日）")
    parser.add_argument("--daily-json", default=None,
                        help="日次の /v1/report（group_by=model）応答 JSON ファイル")
    parser.add_argument("--weekly-json", default=None,
                        help="週次の /v1/report（group_by=model）応答 JSON ファイル")
    parser.add_argument("--monthly-json", default=None,
                        help="月次の /v1/report（group_by=model）応答 JSON ファイル")
    parser.add_argument("--weekly-days-json", default=None,
                        help="週次の /v1/report（group_by=day）応答 JSON ファイル")
    parser.add_argument("--monthly-days-json", default=None,
                        help="月次の /v1/report（group_by=day）応答 JSON ファイル")
    args = parser.parse_args()

    now = datetime.now(JST)
    dates = report_dates(now)
    daily_date = args.date or dates["daily"].isoformat()
    wf, wt = dates["week"][0].isoformat(), dates["week"][1].isoformat()
    mf, mt = dates["month"][0].isoformat(), dates["month"][1].isoformat()

    body = daily = None
    # 取得済み JSON を渡された場合は、その時点が分からないため「不明」とする
    collected_at = None
    if args.weekly_json and args.monthly_json:
        body = {"last_7d": _window(json.loads(Path(args.weekly_json).read_text()), wf, wt),
                "last_30d": _window(json.loads(Path(args.monthly_json).read_text()), mf, mt)}
    if args.daily_json:
        daily = json.loads(Path(args.daily_json).read_text())
    if body is None or daily is None:
        if body is None:
            collected_at = fetch_collected_at()
        fetched_body, fetched_daily = fetch_all(daily_date, dates["week"], dates["month"])
        body = body if body is not None else fetched_body
        daily = daily if daily is not None else fetched_daily
    if args.weekly_days_json:
        body["last_7d"]["by_day"] = _days(
            json.loads(Path(args.weekly_days_json).read_text()), wf, wt)
    if args.monthly_days_json:
        body["last_30d"]["by_day"] = _days(
            json.loads(Path(args.monthly_days_json).read_text()), mf, mt)

    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    tables = build_tables(daily, daily_date)
    (out_dir / "usage_tables.md").write_text(tables + "\n")
    (out_dir / "usage.html").write_text(build_html(body, now, collected_at))
    print(tables)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
