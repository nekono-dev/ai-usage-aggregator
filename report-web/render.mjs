// usage_charts.py の Node 移植（描画専用）。
// 関数構成・出力は Python 版に合わせ、可能な限りバイト単位で一致させる。
//
// Python との差異で注意した点:
// - float 書式（f"{v:,.2f}" / f"{v:.1f}" 等）は Python が「正確な二進値に
//   対する round-half-even」で丸めるため、BigInt で正確な十進展開をして
//   同じ丸めを再現する（pyFixed）。
// - 書式指定なしの float 埋め込み（f"{cx}" 等）は Python の str(float)
//   （最短往復表現、整数値は "100.0"）を pyStr で再現する。
// - sorted は安定ソート前提（Python / JS とも安定）。

export const FAMILY_COLORS = {
  Claude: ["#dc2626", "#ea580c", "#d97706", "#db2777", "#f59e0b", "#991b1b"],
  Codex: ["#2563eb", "#7c3aed", "#0891b2", "#4f46e5", "#0d9488", "#1e40af"],
  Other: ["#666666", "#888888"],
};
export const GROUPS = ["Claude", "Codex", "Other"];

// ---------- Python 互換の数値書式 ----------

// double の正確な十進展開 {neg, digits, exp}（値 = ±digits × 10^exp）を返す。
function exactDecimal(x) {
  if (x === 0) return { neg: Object.is(x, -0), digits: 0n, exp: 0 };
  const buf = new DataView(new ArrayBuffer(8));
  buf.setFloat64(0, x, false);
  const hi = buf.getUint32(0, false);
  const lo = buf.getUint32(4, false);
  const neg = (hi >>> 31) !== 0;
  const expBits = (hi >>> 20) & 0x7ff;
  let mant = (BigInt(hi & 0xfffff) << 32n) | BigInt(lo);
  let e2;
  if (expBits === 0) {
    e2 = -1074;
  } else {
    mant |= 1n << 52n;
    e2 = expBits - 1075;
  }
  if (e2 >= 0) return { neg, digits: mant << BigInt(e2), exp: 0 };
  return { neg, digits: mant * 5n ** BigInt(-e2), exp: e2 };
}

// Python の f"{x:.Nf}" / f"{x:,.Nf}"（round-half-even、正確な二進値基準）。
export function pyFixed(x, decimals, group = false) {
  if (Number.isNaN(x)) return "nan";
  if (!Number.isFinite(x)) return x > 0 ? "inf" : "-inf";
  const { neg, digits, exp } = exactDecimal(x);
  const shift = exp + decimals;
  let scaled;
  if (shift >= 0) {
    scaled = digits * 10n ** BigInt(shift);
  } else {
    const div = 10n ** BigInt(-shift);
    const q = digits / div;
    const r = digits % div;
    const twice = r * 2n;
    if (twice > div) scaled = q + 1n;
    else if (twice < div) scaled = q;
    else scaled = q % 2n === 0n ? q : q + 1n; // ちょうど半分は偶数側へ
  }
  let s = scaled.toString();
  let intPart;
  let fracPart = "";
  if (decimals > 0) {
    s = s.padStart(decimals + 1, "0");
    intPart = s.slice(0, s.length - decimals);
    fracPart = s.slice(s.length - decimals);
  } else {
    intPart = s;
  }
  if (group) intPart = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return (neg ? "-" : "") + intPart + (decimals > 0 ? "." + fracPart : "");
}

// Python の str(float)（最短往復表現。整数値は "100.0" の形）。
export function pyStr(x) {
  if (Number.isNaN(x)) return "nan";
  if (!Number.isFinite(x)) return x > 0 ? "inf" : "-inf";
  let s = String(x);
  if (!/[.eE]/.test(s)) s += ".0";
  return s;
}

// Python の str.capitalize()（先頭を大文字、残りを小文字）。
function pyCapitalize(s) {
  return s.length ? s.charAt(0).toUpperCase() + s.slice(1).toLowerCase() : s;
}

// dict.get(key, default) 相当（プロトタイプ汚染回避のため hasOwnProperty で判定）。
function getD(obj, key, dflt) {
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : dflt;
}

// ---------- 日付（report_dates 相当） ----------

function toISO(dt) {
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function addDaysISO(iso, delta) {
  const [y, m, d] = iso.split("-").map(Number);
  return toISO(new Date(Date.UTC(y, m - 1, d) + delta * 86400000));
}

// 対象日を決める（JST）。now は時刻（Date）。
// 日次は 12:00 前は前日、12:00 以降は当日。週次・月次は常に前日を
// 末日とする（週次は7日間、月次は30日間）。
export function reportDates(now) {
  const jst = new Date(now.getTime() + 9 * 3600 * 1000);
  const today = toISO(jst);
  const yesterday = addDaysISO(today, -1);
  return {
    daily: jst.getUTCHours() >= 12 ? today : yesterday,
    week: [addDaysISO(yesterday, -6), yesterday],
    month: [addDaysISO(yesterday, -29), yesterday],
  };
}

// ---------- 整形 ----------

export function groupOf(model) {
  if (model.startsWith("claude")) return "Claude";
  if (
    model.startsWith("gpt") ||
    model.startsWith("codex") ||
    model.startsWith("o1") ||
    model.startsWith("o3") ||
    model.startsWith("o4")
  )
    return "Codex";
  return "Other";
}

export function displayName(model) {
  if (model.startsWith("claude-")) {
    const rest = model.slice("claude-".length);
    const parts = rest.split("-");
    const arr =
      parts.length > 1
        ? [pyCapitalize(parts[0]), parts.slice(1).join(".")]
        : parts;
    return arr.join(" ");
  }
  if (model.startsWith("gpt-")) {
    return (
      "GPT-" +
      model
        .slice("gpt-".length)
        .replaceAll("-sol", " Sol")
        .replaceAll("-luna", " Luna")
    );
  }
  return model;
}

export function fmtM(tokens) {
  return pyFixed(tokens / 1_000_000, 2, true) + "M";
}

function fmtCost(v) {
  return "$" + pyFixed(v, 2, true);
}

export function modelsOf(window, group = null) {
  const ms = (window.by_model || []).filter(
    (m) => m.total_tokens > 0 && (group === null || groupOf(m.model) === group),
  );
  return ms.sort((a, b) => b.total_tokens - a.total_tokens);
}

export function buildTables(daily, dailyDate) {
  const rows = (daily.groups || [])
    .filter((g) => g.total_tokens > 0)
    .map((g) => ({
      model: g.group,
      total_tokens: g.total_tokens,
      api_equivalent_cost_usd: g.api_equivalent_cost_usd,
      records: g.records,
    }));
  const lines = [];
  let grandTok = 0;
  let grandCost = 0.0;
  let grandRecords = 0;
  for (const group of GROUPS) {
    const ms = rows
      .filter((m) => groupOf(m.model) === group)
      .sort((a, b) => b.total_tokens - a.total_tokens);
    if (!ms.length) continue;
    const subTok = ms.reduce((s, m) => s + m.total_tokens, 0);
    const subCost = ms.reduce((s, m) => s + m.api_equivalent_cost_usd, 0);
    grandTok += subTok;
    grandCost += subCost;
    grandRecords += ms.reduce((s, m) => s + m.records, 0);
    lines.push(`**${group}（日次）**`);
    lines.push("");
    lines.push("| モデル | 利用量 | API換算 |");
    lines.push("|---|---:|---:|");
    for (const m of ms) {
      lines.push(
        `| ${displayName(m.model)} | ${fmtM(m.total_tokens)} | ${fmtCost(m.api_equivalent_cost_usd)} |`,
      );
    }
    lines.push(
      `| **${group} 小計** | **${fmtM(subTok)}** | **${fmtCost(subCost)}** |`,
    );
    lines.push("");
  }
  lines.push(
    `日次合計: ${fmtM(grandTok)} / 換算 ${fmtCost(grandCost)}（${grandRecords}件、${dailyDate}）`,
  );
  return lines.join("\n");
}

// ---------- グラフ ----------

// later は body に現れないモデルの追加分。既存の割当はずらさない
export function assignColors(body, later = []) {
  const colorOf = {};
  const counters = {};
  function add(raw) {
    const name = displayName(raw);
    if (Object.prototype.hasOwnProperty.call(colorOf, name)) return;
    const fam = groupOf(raw);
    const i = getD(counters, fam, 0);
    counters[fam] = i + 1;
    const palette = FAMILY_COLORS[fam];
    colorOf[name] = palette[i % palette.length];
  }
  const names = new Set();
  for (const key of ["last_7d", "last_30d"]) {
    for (const m of body[key].by_model || []) {
      if (m.total_tokens > 0) names.add(m.model);
    }
  }
  for (const raw of [...names].sort()) add(raw);
  // 前期間にだけ現れるモデルは、既存の割当をずらさないよう後から足す
  const extra = new Set();
  for (const models of Object.values(body.by_day_models || {})) {
    for (const [raw, v] of Object.entries(models)) {
      if (v.total_tokens > 0) extra.add(raw);
    }
  }
  for (const raw of [...extra].sort()) add(raw);
  for (const raw of [...later].sort()) add(raw);
  return colorOf;
}

export function barRows(ms, vkey, colorOf) {
  const maxV0 = ms.length ? Math.max(...ms.map((m) => m[vkey])) : 0;
  const maxV = maxV0 || 1;
  const parts = ['<div class="rows">'];
  for (const m of ms) {
    const name = displayName(m.model);
    const w = (m[vkey] / maxV) * 100;
    const color = getD(colorOf, name, "#666");
    const cls = w >= 40 ? "in" : "out";
    const label = vkey === "total_tokens" ? fmtM(m[vkey]) : fmtCost(m[vkey]);
    parts.push(
      `<div class="row" data-legend-series="${m.model}">` +
        `<span class="rbar"><span class="rtrack">` +
        `<i style="width:${pyFixed(w, 1)}%;background:${color}"></i></span>` +
        `<span class="rname ${cls}" style="left:${cls === "in" ? "6px" : pyFixed(w, 1) + "%"}">${name}</span>` +
        `<span class="rvalue" style="left:${pyFixed(w, 1)}%">${label}</span></span></div>`,
    );
  }
  parts.push("</div>");
  return parts.join("");
}

// モデル別の横棒（題目＋利用量／金額の2種類）。label は題目の前に付ける
// 対象の説明で、省くと期間の合計。利用が無ければ空文字
export function modelBars(window, colorOf, label = "") {
  const variants = [];
  let hasAny = false;
  for (const [key, vkey] of [
    ["tokens", "total_tokens"],
    ["cost", "api_equivalent_cost_usd"],
  ]) {
    const ms = [];
    for (const group of GROUPS) {
      ms.push(
        ...modelsOf(window, group).sort((a, b) => b[vkey] - a[vkey]),
      );
    }
    if (ms.length) hasAny = true;
    const hidden = key === "tokens" ? "" : " hidden";
    variants.push(
      `<div data-bars="${key}"${hidden}>${ms.length ? barRows(ms, vkey, colorOf) : ""}</div>`,
    );
  }
  if (!hasAny) return "";
  return (
    `<div class="pie-title">${label}モデル別` +
    `<span data-total="tokens">利用量</span>` +
    `<span data-total="cost" hidden>金額</span></div>` +
    variants.join("")
  );
}

// 単価表は ai-usage-aggregator の app/prices.py と同一に保つ。API は
// カテゴリ別の金額を返さないため、カテゴリ別トークン数に単価を掛けて
// 寄与額を算出し、合計が API の換算額と一致するよう比例配分する。
export const PRICES = {
  "claude-opus-5-5": [4.0, 20.0, 0.2, 5.0],
  "claude-sonnet-5-5": [2.0, 10.0, 0.1, 2.5],
  "claude-haiku-5-5": [0.1, 0.5, 0.01, 0.125],
  "gpt-6.1-sol": [2.0, 10.0, 0.1, 2.5],
  "gpt-6.2-sol": [2.0, 10.0, 0.1, 2.5],
  "gpt-6-luna": [0.1, 0.5, 0.01, 0.125],
};
export const FALLBACK_MODEL = {
  claude: "claude-sonnet-5-5",
  gpt: "gpt-6.1-sol",
  codex: "gpt-6.1-sol",
};
// カテゴリの並び・色はレポート全体で共通（凡例は単価グラフブロックの
// 題目の直下に一度だけ置く）
export const CATS = [
  ["cache_read", "キャッシュ読", "#9aa5b1"],
  ["cache_write", "キャッシュ書", "#f59e0b"],
  ["input", "入力", "#2563eb"],
  ["output", "出力", "#dc2626"],
];
const CAT_KEY = {
  cache_read: "cache_read_tokens",
  cache_write: "cache_write_tokens",
  input: "input_tokens",
  output: "output_tokens",
};
const CAT_RATE_IDX = { input: 0, output: 1, cache_read: 2, cache_write: 3 };

function rates(model) {
  if (model in PRICES) return PRICES[model];
  let best = null;
  for (const key of Object.keys(PRICES)) {
    if (model.startsWith(key) && (best === null || key.length > best.length)) {
      best = key;
    }
  }
  if (best !== null) return PRICES[best];
  for (const [prefix, fb] of Object.entries(FALLBACK_MODEL)) {
    if (model.startsWith(prefix)) return PRICES[fb];
  }
  return PRICES["claude-sonnet-5-5"];
}

function fmtEff(v) {
  return v < 1 ? "$" + pyFixed(v, 3) : "$" + pyFixed(v, 2);
}

function fmtContrib(v) {
  return v >= 0.01 ? "$" + pyFixed(v, 3) : "$" + pyFixed(v, 4);
}

// 凡例の1項目（複数選択のボタン）。押すたびに選択へ加わり、外れる。
// 選択の反映は SORT_SCRIPT の applyLegend が行う
export function legendItem(key, color, label, extra = "") {
  return (
    `<button type="button" class="legend-item" data-legend-item="${key}" aria-pressed="false">` +
    `<span class="legend-check" aria-hidden="true"></span>` +
    `<i style="background:${color}"></i><span>${label}</span>${extra}</button>`
  );
}
export const legendClear = (label = "すべて表示") =>
  `<button type="button" class="legend-clear" data-legend-clear hidden>${label}</button>`;

export function unitPriceChart(window, colorOf, scope = "unitprice") {
  const items = [];
  for (const m of window.by_model ?? []) {
    const total = m.total_tokens;
    if (total <= 0) continue;
    const toks = {};
    let anyTok = false;
    for (const [cid] of CATS) {
      toks[cid] = getD(m, CAT_KEY[cid], 0);
      if (toks[cid]) anyTok = true;
    }
    if (!anyTok) continue;
    const r = rates(m.model);
    const raw = {};
    let s = 0;
    for (const [cid] of CATS) {
      raw[cid] = (toks[cid] * r[CAT_RATE_IDX[cid]]) / 1e6;
      s += raw[cid];
    }
    const scale = s > 0 ? m.api_equivalent_cost_usd / s : 0.0;
    const contrib = {};
    for (const [cid] of CATS) {
      contrib[cid] = (raw[cid] * scale) / total * 1e6;
    }
    items.push({
      name: displayName(m.model),
      eff: (m.api_equivalent_cost_usd / total) * 1e6,
      contrib,
    });
  }
  if (!items.length) return "";
  items.sort((a, b) => a.eff - b.eff);
  const mx = Math.max(...items.map((i) => i.eff)) || 1;
  const legend = CATS.map(([cid, n, c]) => legendItem(cid, c, n)).join("");
  const parts = [
    `<div class="chart seg" data-key="unitprice" data-legend-root="${scope}">` +
      '<span class="drag-handle">⠿</span>' +
      '<div class="pie-title">モデル別単価（$/1M）</div>' +
      `<div class="cat-legend">${legend}${legendClear()}</div>` +
      "<div data-uprice>",
  ];
  for (const it of items) {
    const w = (it.eff / mx) * 100;
    const color = getD(colorOf, it.name, "#666");
    const cls = w >= 40 ? "in" : "out";
    const cmax = Math.max(...CATS.map(([cid]) => it.contrib[cid])) || 1;
    const drows = [];
    for (const [cid, , ccol] of CATS) {
      const cw = (it.contrib[cid] / cmax) * 100;
      const val = fmtContrib(it.contrib[cid]);
      const lab =
        cw >= 18
          ? `<span class="up-dval in" style="left:6px">${val}</span>`
          : `<span class="up-dval out" style="left:calc(${pyFixed(cw, 1)}% + 6px)">${val}</span>`;
      drows.push(
        `<div class="up-drow" data-legend-series="${cid}">` +
          `<span class="up-chip" style="background:${ccol}"></span>` +
          `<span class="up-track">` +
          `<i style="width:${pyFixed(cw, 1)}%;background:${ccol}"></i>${lab}` +
          `</span></div>`,
      );
    }
    parts.push(
      `<div class="up-item"><div class="row up-head"><span class="rbar">` +
        `<span class="rtrack">` +
        `<i style="width:${pyFixed(w, 1)}%;background:${color}"></i></span>` +
        `<span class="rname ${cls}" style="left:${cls === "in" ? "6px" : pyFixed(w, 1) + "%"}">${it.name}</span>` +
        `<span class="rvalue" style="left:${pyFixed(w, 1)}%">${fmtEff(it.eff)}</span>` +
        `<span class="up-chev">›</span></span></div>` +
        `<div class="up-detail">${drows.join("")}</div></div>`,
    );
  }
  parts.push("</div></div>");
  return parts.join("");
}

// 積み上げ面の帯は、大きな面同士の色差を抑えるため、棒・円の階調
// パレットとは別に、明度を落とした深い色調のペアを使う（2026-11-26
// ユーザ決定「案2」）。Claude は暖色系、Codex は寒色系。
export const BAND_COLORS = { Claude: "#c24b42", Codex: "#3f66b3", Other: "#707070" };
export const LINE_SERIES = [
  ["Claude", "Claude", BAND_COLORS.Claude],
  ["Codex", "Codex", BAND_COLORS.Codex],
  ["Other", "Other", BAND_COLORS.Other],
];

export function lineChart(window) {
  const days = window.by_day || [];
  if (!days.length) return "";
  const W = 600.0;
  const H = 168.0;
  const x0 = 4.0;
  const xRight = 596.0;
  const yTop = 16.0;
  const yBase = 138.0;
  const n = days.length;
  const hasVendors = days.some(
    (d) => d.vendors && Object.keys(d.vendors).length > 0,
  );

  function vend(d, name, vkey) {
    const v = (d.vendors || {})[name];
    return v ? v[vkey] : 0;
  }

  const blocks = [];
  for (const [key, vkey, fmt] of [
    ["tokens", "total_tokens", fmtM],
    ["cost", "api_equivalent_cost_usd", fmtCost],
  ]) {
    const cum = { Claude: [], Codex: [], Other: [], Total: [] };
    const run = { Claude: 0, Codex: 0, Other: 0, Total: 0 };
    for (const d of days) {
      for (const name of ["Claude", "Codex", "Other"]) run[name] += vend(d, name, vkey);
      run.Total += d[vkey];
      cum.Claude.push(run.Claude);
      cum.Codex.push(run.Claude + run.Codex);
      cum.Other.push(run.Claude + run.Codex + run.Other);
      cum.Total.push(run.Total);
    }
    const maxv = Math.max(...cum.Total) || 1;
    const scale = (yBase - yTop) / maxv;

    const bands = []; // {name, label, color, top, bottom, final}
    if (hasVendors) {
      let prev = null;
      for (const [name, label, color] of LINE_SERIES) {
        const top = cum[name];
        if (!days.some((d) => vend(d, name, vkey))) {
          prev = top;
          continue;
        }
        bands.push({
          name,
          label,
          color,
          top,
          bottom: prev,
          final: top[top.length - 1] - (prev ? prev[prev.length - 1] : 0),
        });
        prev = top;
      }
    } else {
      bands.push({
        name: "Total",
        label: "トータル",
        color: BAND_COLORS.Other,
        top: cum.Total,
        bottom: null,
        final: cum.Total[cum.Total.length - 1],
      });
    }

    // ラベル配置: 帯の厚みと見積り幅で内側／外側を決める
    const estW = (text) => 14.0 + text.length * 8.1;
    const px1 = xRight;
    const xs = (i) => x0 + (px1 - x0) * (n > 1 ? i / (n - 1) : 0.5);
    const ptsOf = (c) => c.map((v, i) => [xs(i), yBase - v * scale]);

    function areaPath(top, bottom) {
      const fwd = top
        .map(([x, y]) => `L ${pyFixed(x, 1)},${pyFixed(y, 1)}`)
        .join(" ");
      if (bottom === null) {
        return (
          `M ${pyFixed(top[0][0], 1)},${pyFixed(yBase, 1)} ${fwd} ` +
          `L ${pyFixed(top[top.length - 1][0], 1)},${pyFixed(yBase, 1)} Z`
        );
      }
      const back = [...bottom]
        .reverse()
        .map(([x, y]) => `L ${pyFixed(x, 1)},${pyFixed(y, 1)}`)
        .join(" ");
      return `M ${pyFixed(top[0][0], 1)},${pyFixed(top[0][1], 1)} ${fwd} ${back} Z`;
    }

    function interpY(pts, x) {
      // 折れ線上の x における y（線形補間）
      if (x <= pts[0][0]) return pts[0][1];
      for (let i = 0; i < pts.length - 1; i++) {
        const [ax, ay] = pts[i];
        const [bx, by] = pts[i + 1];
        if (x <= bx) return bx === ax ? ay : ay + ((by - ay) * (x - ax)) / (bx - ax);
      }
      return pts[pts.length - 1][1];
    }

    // ラベルは常にグラフの内部に置く。基本は帯の中心に置き、帯の上端が
    // 左へ向かって下がる分でラベルの左上隅が帯の上へ出る場合は、その
    // 分だけ下へずらす。
    const labelCy = {};
    for (const b of bands) {
      const text = `${b.label} ${fmt(b.final)}`;
      const tY = yBase - b.top[b.top.length - 1] * scale;
      const bY = yBase - (b.bottom ? b.bottom[b.bottom.length - 1] * scale : 0.0);
      const topAtLeft = interpY(ptsOf(b.top), xRight - 8 - estW(text));
      const cy = Math.max((tY + bY) / 2, topAtLeft + 11.0);
      labelCy[b.name] = Math.min(cy, yBase - 11.0);
    }

    // ラベル同士が近すぎる場合は、下の帯のラベルを下へ逃がして
    // 17px の間隔を確保する（逃がし切れない場合だけ上のを上げる）。
    const names = bands.map((b) => b.name);
    for (let i = 1; i < names.length; i++) {
      const upper = names[i];
      const lower = names[i - 1];
      if (labelCy[upper] > labelCy[lower] - 17.0) {
        labelCy[lower] = Math.min(yBase - 11.0, labelCy[upper] + 17.0);
      }
      if (labelCy[upper] > labelCy[lower] - 17.0) {
        labelCy[upper] = labelCy[lower] - 17.0;
      }
    }

    let shapes = "";
    for (const b of bands) {
      shapes += `<path d="${areaPath(ptsOf(b.top), b.bottom ? ptsOf(b.bottom) : null)}" fill="${b.color}"/>`;
    }
    for (const b of bands) {
      const cy = labelCy[b.name];
      const text = `${b.label} ${fmt(b.final)}`;
      const gx = xRight - 8 - estW(text);
      shapes +=
        `<rect x="${pyFixed(gx, 1)}" y="${pyFixed(cy - 5, 1)}" width="10" height="10" ` +
        `fill="${b.color}" stroke="#fff" stroke-width="1.5"/>` +
        `<text class="alabel" x="${pyFixed(gx + 14, 1)}" y="${pyFixed(cy + 5, 1)}">${text}</text>`;
    }
    const idx = [...new Set([0, Math.floor((n - 1) / 2), n - 1])].sort(
      (a, b) => a - b,
    );
    const xlabels = idx
      .map(
        (i) =>
          `<text x="${pyFixed(xs(i), 1)}" y="156" font-size="10" fill="currentColor" ` +
          `text-anchor="${i === 0 ? "start" : i === n - 1 ? "end" : "middle"}">` +
          `${days[i].date.slice(5)}</text>`,
      )
      .join("");
    const hidden = key === "tokens" ? "" : " hidden";
    blocks.push(
      `<div data-line="${key}"${hidden}>` +
        `<svg viewBox="0 0 ${pyFixed(W, 0)} ${pyFixed(H, 0)}" role="img" aria-label="日次推移" ` +
        `style="width:100%;height:auto;display:block">` +
        `<line x1="${pyStr(x0)}" y1="${pyStr(yTop)}" x2="${pyStr(px1)}" y2="${pyStr(yTop)}" stroke="currentColor" stroke-opacity="0.15"/>` +
        `<line x1="${pyStr(x0)}" y1="${pyStr(yBase)}" x2="${pyStr(px1)}" y2="${pyStr(yBase)}" stroke="currentColor" stroke-opacity="0.3"/>` +
        `<text x="${pyStr(x0)}" y="11" font-size="10" fill="currentColor">${fmt(maxv)}</text>` +
        `${shapes}${xlabels}</svg></div>`,
    );
  }
  return (
    `<div class="chart seg" data-key="daily"><span class="drag-handle">⠿</span>` +
    `<div class="pie-title">日次推移` +
    `（<span data-total="tokens">利用量</span>` +
    `<span data-total="cost" hidden>金額</span>）</div>` +
    `${blocks.join("")}</div>`
  );
}

function niceMax(v) {
  if (v <= 0) return 1.0;
  const p = 10 ** Math.floor(Math.log10(v));
  const n = v / p;
  const s = n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10;
  return s * p;
}

function fmtAxis(v, vkey) {
  if (vkey === "api_equivalent_cost_usd") return "$" + pyFixed(v, 0, true);
  if (v >= 1e9) return pyFixed(v / 1e9, 1).replace(/0+$/, "").replace(/\.$/, "") + "B";
  if (v >= 1e6) return pyFixed(v / 1e6, 0) + "M";
  if (v >= 1e3) return pyFixed(v / 1e3, 0) + "K";
  return pyFixed(v, 0);
}

export function trendSeries(body) {
  const perDay = body.by_day_models || {};
  if (!Object.keys(perDay).length) return [];
  const present = new Set();
  for (const models of Object.values(perDay)) {
    for (const [raw, v] of Object.entries(models)) {
      if (v.total_tokens > 0) present.add(raw);
    }
  }
  if (!present.size) return [];
  const series = [{ id: "__all__", name: "トータル", color: BAND_COLORS.Other }];
  for (const fam of GROUPS) {
    if ([...present].some((r) => groupOf(r) === fam)) {
      series.push({
        id: `__${fam.toLowerCase()}__`,
        name: `${fam} トータル`,
        color: BAND_COLORS[fam],
      });
    }
  }
  const tot60 = {};
  for (const models of Object.values(perDay)) {
    for (const [raw, v] of Object.entries(models)) {
      tot60[raw] = (tot60[raw] || 0) + v.total_tokens;
    }
  }
  const colorOf = assignColors(body);
  for (const group of GROUPS) {
    const ms = [...present]
      .filter((r) => groupOf(r) === group)
      .sort((a, b) => (tot60[b] || 0) - (tot60[a] || 0));
    for (const raw of ms) {
      series.push({
        id: raw,
        name: displayName(raw),
        color: getD(colorOf, displayName(raw), "#666"),
      });
    }
  }
  return series;
}

function trendValues(perDay, dates, selId, vkey) {
  const out = [];
  for (const d of dates) {
    const models = perDay[d] || {};
    if (selId === "__all__") {
      out.push(Object.values(models).reduce((s, v) => s + v[vkey], 0));
    } else if (selId.startsWith("__")) {
      const fam = pyCapitalize(selId.replace(/^_+|_+$/g, ""));
      out.push(
        Object.entries(models).reduce(
          (s, [m, v]) => (groupOf(m) === fam ? s + v[vkey] : s),
          0,
        ),
      );
    } else {
      const v = models[selId];
      out.push(v ? v[vkey] : 0);
    }
  }
  return out;
}

// 折れ線の描画領域（全体の幅・高さと、左右上下の余白）
export const TREND_BOX = { W: 620.0, H: 232.0, L: 52.0, R: 10.0, T: 8.0, B: 24.0 };

// bars は折れ線の下に続けて置く、期間合計のモデル別の横棒
export function trendChart(body, window, series, bars = "") {
  const perDay = body.by_day_models || {};
  const curDates = (window.by_day || []).map((d) => d.date);
  if (!Object.keys(perDay).length || !series.length || !curDates.length) return "";
  const n = curDates.length;
  const prevDates = [];
  for (let i = 0; i < n; i++) prevDates.push(addDaysISO(curDates[0], -(n - i)));
  const { W, H, L, R, T, B } = TREND_BOX;
  const iw = W - L - R;
  const ih = H - T - B;
  const X = (i) => L + (n === 1 ? iw / 2 : (i * iw) / (n - 1));

  // 全系列を1つの SVG に重ね、選んだ系列だけを濃くする（複数選択）。
  // 縦軸は選んだ系列に合わせて JS（layoutTrend）が引き直す。初期表示は
  // 既定のトータルに合わせた軸で、トータル以外は薄く描く
  function svg(vkey) {
    const data = series.map((sel) => ({
      sel,
      cur: trendValues(perDay, curDates, sel.id, vkey),
      prev: trendValues(perDay, prevDates, sel.id, vkey),
    }));
    const total = data[0];
    const vmax = niceMax(
      Math.max(...total.cur, ...(total.prev.some((v) => v > 0) ? total.prev : [])) || 0,
    );
    const Y = (v) => T + ih - (v / vmax) * ih;
    const path = (vals) =>
      "M " + vals.map((v, i) => `${pyFixed(X(i), 1)},${pyFixed(Y(v), 1)}`).join(" L ");
    const parts = [
      `<svg viewBox="0 0 ${pyFixed(W, 0)} ${pyFixed(H, 0)}" role="img" ` +
        `aria-label="モデル別推移" style="width:100%;height:auto;display:block" ` +
        `data-tchart="${vkey}" data-tn="${n}">`,
    ];
    for (let s = 0; s < 5; s++) {
      const v = (vmax * s) / 4;
      const y = Y(v);
      parts.push(
        `<line data-tgrid="${s}" x1="${pyStr(L)}" y1="${pyFixed(y, 1)}" x2="${pyStr(W - R)}" y2="${pyFixed(y, 1)}" ` +
          `stroke="currentColor" stroke-opacity="0.12"/>`,
      );
      parts.push(
        `<text data-taxis="${s}" x="${pyStr(L - 6)}" y="${pyFixed(y + 3, 1)}" font-size="10" ` +
          `fill="currentColor" text-anchor="end">${fmtAxis(v, vkey)}</text>`,
      );
    }
    parts.push(
      `<line x1="${pyStr(L)}" y1="${pyStr(T + ih)}" x2="${pyStr(W - R)}" y2="${pyStr(T + ih)}" ` +
        `stroke="currentColor" stroke-opacity="0.3"/>`,
    );
    const step = n <= 7 ? 1 : 5;
    for (let i = 0; i < n; i++) {
      if (i % step === 0 || i === n - 1) {
        parts.push(
          `<text x="${pyFixed(X(i), 1)}" y="${pyStr(H - 8)}" font-size="10" ` +
            `fill="currentColor" text-anchor="middle">${curDates[i].slice(5)}</text>`,
        );
      }
    }
    for (const { sel, cur, prev } of data) {
      const prevHas = prev.some((v) => v > 0);
      parts.push(
        `<g data-legend-series="${sel.id}"${sel.id === "__all__" ? ' class="legend-on"' : ""} ` +
          `data-cur="${cur.join(",")}" data-prev="${prev.join(",")}">` +
          (prevHas
            ? `<path data-tpath="prev" d="${path(prev)}" fill="none" stroke="${sel.color}" ` +
              `stroke-width="2" stroke-dasharray="5 4" opacity="0.55"/>`
            : "") +
          `<path data-tpath="cur" d="${path(cur)}" fill="none" stroke="${sel.color}" stroke-width="2.5"/>` +
          `<circle cx="${pyFixed(X(n - 1), 1)}" cy="${pyFixed(Y(cur[n - 1]), 1)}" r="3.5" fill="${sel.color}"/></g>`,
      );
    }
    parts.push("</svg>");
    return parts.join("");
  }

  const chips = series
    .map((s) => {
      const on = s.id === "__all__";
      return (
        `<button type="button" data-tchip="${s.id}" data-legend-item="${s.id}"` +
        `${on ? ' class="active sel" aria-pressed="true"' : ' aria-pressed="false"'}>` +
        `<span class="legend-check" aria-hidden="true">${on ? "✓" : ""}</span>` +
        `<span class="dot" style="background:${s.color}"></span>${s.name}</button>`
      );
    })
    .join("");
  const variants = [
    ["tokens", "total_tokens"],
    ["cost", "api_equivalent_cost_usd"],
  ].map(
    ([key, vkey]) =>
      `<div data-tsvg="${key}"${key === "tokens" ? "" : " hidden"}>${svg(vkey)}</div>`,
  );
  return (
    `<div class="chart seg has-legend-selection" data-key="trend" data-legend-root="trend" data-legend-default="__all__">` +
    `<span class="drag-handle">⠿</span>` +
    `<div class="pie-title">モデル別推移` +
    `（<span data-total="tokens">利用量</span>` +
    `<span data-total="cost" hidden>金額</span>）</div>` +
    `<div class="trend-legend-row"><div class="model-scroll">${chips}</div>${legendClear("トータルに戻す")}</div>${variants.join("")}` +
    `<div data-tdetail style="margin-top:10px">${bars}</div></div>`
  );
}

export const SORT_SCRIPT = `<script>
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
</script>`;

const DEG = Math.PI / 180; // math.radians と同じ変換係数

export function pieChart(window, colorOf, valueKey = "total_tokens", scope = "share") {
  const ms = [];
  for (const group of GROUPS) {
    ms.push(...modelsOf(window, group).sort((a, b) => b[valueKey] - a[valueKey]));
  }
  const total = ms.reduce((s, m) => s + m[valueKey], 0) || 1;
  const cx = 100.0;
  const cy = 100.0;
  const r = 88.0;
  let angle = -90.0;
  const paths = [];
  const labels = [];
  for (const m of ms) {
    const frac = m[valueKey] / total;
    const sweep = frac * 360.0;
    const a0 = angle * DEG;
    const a1 = (angle + sweep) * DEG;
    const x0 = cx + r * Math.cos(a0);
    const y0 = cy + r * Math.sin(a0);
    const x1 = cx + r * Math.cos(a1);
    const y1 = cy + r * Math.sin(a1);
    const large = sweep > 180 ? 1 : 0;
    const color = getD(colorOf, displayName(m.model), "#666");
    if (frac >= 0.999) {
      paths.push(
        `<circle data-legend-series="${m.model}" cx="${pyStr(cx)}" cy="${pyStr(cy)}" r="${pyStr(r)}" fill="${color}"/>`,
      );
    } else {
      paths.push(
        `<path data-legend-series="${m.model}" d="M ${pyStr(cx)} ${pyStr(cy)} L ${pyFixed(x0, 1)} ${pyFixed(y0, 1)} A ${pyStr(r)} ${pyStr(r)} 0 ${large} 1 ${pyFixed(x1, 1)} ${pyFixed(y1, 1)} Z" ` +
          `fill="${color}" stroke="#fff" stroke-width="1.5"/>`,
      );
    }
    if (frac >= 0.10) {
      const am = (angle + sweep / 2) * DEG;
      const lx = cx + r * 0.62 * Math.cos(am);
      const ly = cy + r * 0.62 * Math.sin(am);
      const val = valueKey === "total_tokens" ? fmtM(m[valueKey]) : fmtCost(m[valueKey]);
      labels.push(
        `<text data-legend-series="${m.model}" x="${pyFixed(lx, 1)}" y="${pyFixed(ly, 1)}" font-size="12" font-weight="bold" ` +
          `fill="#fff" text-anchor="middle" dominant-baseline="central">` +
          `${val}</text>`,
      );
    }
    angle += sweep;
  }
  const svg =
    `<svg viewBox="0 0 200 200" role="img" aria-label="利用割合" ` +
    `style="width:min(200px,44vw);height:auto;flex:none">${paths.join("")}${labels.join("")}</svg>`;

  const legend = [];
  for (const group of GROUPS) {
    const gms = ms.filter((m) => groupOf(m.model) === group);
    if (!gms.length) continue;
    legend.push(`<div style="font-weight:bold;margin-top:4px">${group}</div>`);
    for (const m of gms) {
      const name = displayName(m.model);
      legend.push(
        legendItem(
          m.model,
          getD(colorOf, name, "#666"),
          name,
          `<span class="pie-pct">${pyFixed((m[valueKey] / total) * 100, 1)}%</span>`,
        ),
      );
    }
  }
  return (
    `<div data-legend-root="${scope}" style="display:flex;gap:16px;align-items:flex-start;justify-content:center">${svg}` +
    `<div class="pie-legend" style="font-size:12px;line-height:1.35;min-width:0">${legend.join("")}${legendClear()}</div></div>`
  );
}

// モデル別の横棒だけを単独で置く形。bars は modelBars の出力
const modelsChart = (bars) =>
  `<div class="chart seg" data-key="models"><span class="drag-handle">⠿</span>${bars}</div>`;

// 利用割合（利用量／金額の2種類の円グラフ）
function shareChart(window, colorOf, scope = "share") {
  return (
    `<div data-key="share" class="pie-group"><span class="drag-handle">⠿</span>` +
    `<div class="chart seg" data-pie="tokens"><div class="pie-title">利用割合（利用量）</div>` +
    `${pieChart(window, colorOf, "total_tokens", scope)}</div>` +
    `<div class="chart seg" data-pie="cost" hidden><div class="pie-title">利用割合（金額）</div>` +
    `${pieChart(window, colorOf, "api_equivalent_cost_usd", scope)}</div></div>`
  );
}

// 週次・月次のグラフを1つだけ描く（カスタム表示用）。描けないときは空文字
export function buildPart(body, period, part) {
  const w = body[period];
  const colorOf = assignColors(body);
  if (part === "trend") return trendChart(body, w, trendSeries(body), modelBars(w, colorOf));
  if (part === "unitprice") return unitPriceChart(w, colorOf, `unitprice-${period}`);
  if (part === "daily") return lineChart(w);
  const hasUsage = modelsOf(w).length > 0;
  if (part === "models") return hasUsage ? modelsChart(modelBars(w, colorOf)) : "";
  if (part === "share") return hasUsage ? shareChart(w, colorOf, `share-${period}`) : "";
  return "";
}

// build_html(body, today) 相当。today は Python 版では datetime で
// タイトル日付（%Y-%m-%d）にのみ使うため、ここでは "YYYY-MM-DD" を受け取る。
// データ時点の行。スマホで1行に収まるよう、年と説明は省く。collectedAt は app が最後にログを収集した時刻（ISO8601、
// 不明なら null）、lastDay はグラフの集計対象の末日。
// 画面では短い間隔の更新が分かるよう、withSeconds で秒まで出す
export function asOfLine(collectedAt, lastDay, withSeconds = false) {
  const t = collectedAt ? new Date(collectedAt) : null;
  let at = "時点不明";
  if (t && !Number.isNaN(t.getTime())) {
    const jst = new Date(t.getTime() + 9 * 3600 * 1000);
    const [date, time] = jst.toISOString().slice(5, withSeconds ? 19 : 16).split("T");
    at = `${date.replace("-", "/")} ${time} 時点`;
  }
  return `<p>${at}（週次・月次は ${lastDay.slice(5).replace("-", "/")} まで）</p>`;
}

// 週次・月次の期間。[body のキー, 表示名, タブの id]
export const PERIODS = [
  ["last_7d", "週次", "weekly"],
  ["last_30d", "月次", "monthly"],
];

// 週次・月次のグラフ部分。ブラウザ側（public/app.mjs）からも使う
export function buildPanels(body) {
  const colorOf = assignColors(body);
  const series = trendSeries(body);
  const panels = [];
  for (const [key, periodLabel, tabId] of PERIODS) {
    const w = body[key];
    const parts = [`<h2>${periodLabel}: ${w.from}〜${w.to}</h2>`];
    const bars = modelBars(w, colorOf);
    const tc = trendChart(body, w, series, bars);
    if (tc) parts.push(tc);
    // 日別の実測が無く折れ線を描けないときは、横棒だけを単独で置く
    else if (bars) parts.push(modelsChart(bars));
    const up = unitPriceChart(w, colorOf, `unitprice-${key}`);
    if (up) parts.push(up);
    const lc = lineChart(w);
    if (lc) parts.push(lc);
    parts.push(shareChart(w, colorOf, `share-${key}`));
    panels.push(`<div class="panel panel-${tabId}">${parts.join("")}</div>`);
  }

  return panels.join("");
}

// ページ全体の枠。head / tail は Web アプリ版だけが使う追加分
function page({ title, asOf, panels, head = "", tail = "", webApp = false }) {
  return `<!DOCTYPE html>
<html lang="ja"><head><meta charset="utf-8">
<title>${title}</title>
${head}<style>
:root{color-scheme:light dark}
body{font-family:system-ui,-apple-system,"Hiragino Sans",sans-serif;max-width:960px;margin:12px auto;padding:0 16px;color:#1a1a1a;background:#fff;line-height:1.5}
h1{font-size:20px;margin:6px 0 2px}
h2{font-size:16px;margin:14px 0 4px}
h3{font-size:14px;margin:12px 0 4px}
p{margin:4px 0 8px}
.tabs > input{display:none}
.tab-labels{display:flex;gap:8px}
.tab-labels label{padding:6px 16px;border:1px solid #ccc;border-radius:999px;cursor:pointer;font-size:13px}
.controls{display:flex;justify-content:space-between;align-items:center;margin:12px 0}
.metric-btns button{padding:6px 16px;margin-left:6px;border:1px solid #ccc;border-radius:999px;background:#fff;cursor:pointer;font-size:13px;color:#1a1a1a}
.metric-btns button.active{background:#1a1a1a;color:#fff;border-color:#1a1a1a}
.panel{display:none}
#tab-weekly:checked ~ .panel-weekly{display:block}
#tab-monthly:checked ~ .panel-monthly{display:block}
#tab-weekly:checked ~ .controls label[for='tab-weekly'],
#tab-monthly:checked ~ .controls label[for='tab-monthly']{background:#1a1a1a;color:#fff;border-color:#1a1a1a}
.chart{border:1px solid #ddd;border-radius:8px;padding:10px 12px;background:#fff;position:relative}
.pie-group{position:relative}
.pie-pct{color:#888;font-size:11px;margin-left:6px}
.drag-handle{position:absolute;top:2px;right:4px;color:#aaa;cursor:grab;touch-action:none;user-select:none;-webkit-user-select:none;font-size:16px;line-height:1;padding:10px;z-index:2}
.drag-slot{border:1px dashed #bbb;border-radius:8px}
.drag-float{position:fixed;z-index:50;margin:0;opacity:.92;box-shadow:0 6px 24px rgba(0,0,0,.25);pointer-events:none}
.trend-legend-row{display:flex;align-items:flex-start;gap:6px}
.trend-legend-row .model-scroll{flex:1;min-width:0}
.trend-legend-row .legend-clear{flex:none;margin:2px 0 0}
.model-scroll{display:flex;gap:6px;overflow-x:auto;padding:2px 0 8px;scrollbar-width:none}
.model-scroll::-webkit-scrollbar{display:none}
.model-scroll button{display:inline-flex;align-items:center;gap:6px;flex:0 0 auto;padding:5px 12px;border:1px solid #ccc;border-radius:999px;background:#fff;cursor:pointer;font-size:12px;color:#1a1a1a}
.model-scroll button .dot{width:9px;height:9px;border-radius:50%}
.model-scroll button.active{background:#1a1a1a;color:#fff;border-color:#1a1a1a}
.seg{margin:8px 0}
.pie-title{font-weight:bold;font-size:13px;margin-bottom:6px;padding-right:24px}
.cat-legend{display:flex;gap:4px 8px;flex-wrap:wrap;align-items:center;font-size:12px;color:#444;margin:0 0 6px;padding-right:24px}
.cat-legend i{display:inline-block;width:10px;height:10px;border-radius:2px}
.legend-item{display:inline-flex;align-items:center;gap:6px;font:inherit;font-size:12px;cursor:pointer;border:1px solid transparent;background:transparent;color:inherit;border-radius:999px;padding:5px 9px;min-height:32px;-webkit-tap-highlight-color:transparent;touch-action:manipulation;text-align:left}
.legend-item i{width:10px;height:10px;border-radius:2px;flex:none}
.legend-check{width:12px;text-align:center;font-weight:700;flex:none}
.legend-item.sel{border-color:currentColor;font-weight:700}
.legend-item.dim{opacity:.38}
.legend-clear{font:inherit;font-size:12px;cursor:pointer;border:1px solid #ccc;background:transparent;color:inherit;border-radius:999px;padding:5px 12px;min-height:32px;margin-left:auto}
.legend-clear[hidden]{display:none}
.pie-legend .legend-item{display:flex;width:100%;white-space:nowrap}
.pie-legend .legend-item>span:nth-child(3){overflow:hidden;text-overflow:ellipsis}
.pie-legend .legend-clear{margin:6px 0 0}
.model-scroll button .legend-check{width:12px}
.model-scroll button.dim{opacity:.55}
[data-legend-series]{transition:opacity .25s ease}
.has-legend-selection [data-legend-series]:not(.legend-on){opacity:.12!important}
.legend-item:focus-visible,.legend-clear:focus-visible,.model-scroll button:focus-visible{outline:2px solid #b45309;outline-offset:2px}
@media (hover:hover){.legend-item:hover{border-color:#c9c2ba}.legend-item.sel:hover{border-color:currentColor}}
@media (prefers-reduced-motion:reduce){[data-legend-series]{transition:none}}
.up-head{cursor:pointer}
[data-uprice] .rtrack{right:84px}
.up-chev{position:absolute;top:0;right:2px;height:16px;display:flex;align-items:center;color:#999;font-size:14px;transition:transform .15s}
.up-item.open .up-chev{transform:rotate(90deg)}
.up-detail{display:none;padding:2px 0 4px 10px}
.up-item.open .up-detail{display:block}
.up-drow{display:flex;align-items:center;gap:7px;margin:5px 0}
.up-chip{width:10px;height:10px;border-radius:2px;flex:none}
.up-track{flex:1;height:16px;background:#eee;border-radius:2px;position:relative;display:block}
.up-track i{position:absolute;left:0;top:0;height:16px;border-radius:2px}
.up-dval{position:absolute;top:50%;transform:translateY(-50%);font-size:11px;font-weight:600;white-space:nowrap}
.up-dval.in{color:#fff}
.up-dval.out{color:#1a1a1a}
.lleg{display:flex;gap:14px;font-size:11px;margin:0 0 4px}
.lleg-i{display:inline-flex;align-items:center;gap:5px}
.lleg-s{display:inline-block;width:14px;height:3px;border-radius:2px}
.alabel{font-size:14px;font-weight:bold;fill:#fff}
.row{display:block;margin:5px 0;font-size:12px}
.rbar{position:relative;height:16px;display:block}
.rtrack{position:absolute;left:0;right:68px;top:0;height:16px}
.rtrack i{position:absolute;left:0;top:0;height:16px}
.rname{position:absolute;top:0;height:16px;display:flex;align-items:center;white-space:nowrap;font-weight:600}
.rname.in{color:#fff}
.rname.out{color:#1a1a1a}
.rvalue{position:absolute;top:0;height:16px;display:flex;align-items:center;white-space:nowrap}
@media (max-width:560px){
body{padding:0 8px}
.row{font-size:11px}
.rbar{height:14px}
.rtrack{right:58px;height:14px}
.rtrack i{height:14px}
.rname{height:14px}
.rvalue{height:14px;font-size:11px}
.chart{padding:8px}
[data-uprice] .rtrack{right:74px}
.up-chev{height:14px}
.tab-labels label{padding:5px 12px}
.metric-btns button{padding:5px 12px}
}
@media (prefers-color-scheme:dark){
body{background:#121212;color:#e8e8e8}
.chart{background:#1e1e1e;border-color:#333}
.tab-labels label{background:#1e1e1e;border-color:#555;color:#e8e8e8}
#tab-weekly:checked ~ .controls label[for='tab-weekly'],
#tab-monthly:checked ~ .controls label[for='tab-monthly']{background:#fff;color:#000;border-color:#fff}
.metric-btns button{background:#1e1e1e;border-color:#555;color:#e8e8e8}
.metric-btns button.active{background:#fff;color:#000;border-color:#fff}
.model-scroll button{background:#1e1e1e;border-color:#555;color:#e8e8e8}
.model-scroll button.active{background:#fff;color:#000;border-color:#fff}
.drag-slot{border-color:#444}
.cat-legend{color:#bbb}
.legend-clear{border-color:#555}
.legend-item:focus-visible,.legend-clear:focus-visible,.model-scroll button:focus-visible{outline-color:#f59e0b}
.up-track{background:#333}
.up-dval.out{color:#e8e8e8}
.rname.out{color:#e8e8e8}
.pie-pct{color:#aaa}
}
</style>
</head><body>
<h1>AI利用量</h1>
<p>金額は API 換算の参考値。</p>
${asOf}
<div class="tabs">
${webApp ? `<input type="radio" name="period" id="tab-custom">\n<input type="radio" name="period" id="tab-realtime" checked>\n` : ""}<input type="radio" name="period" id="tab-weekly"${webApp ? "" : " checked"}>
<input type="radio" name="period" id="tab-monthly">
<div class="controls">
<div class="tab-labels">${webApp ? `<label for="tab-custom">カスタム</label><label for="tab-realtime">日次</label>` : ""}<label for="tab-weekly">週次</label><label for="tab-monthly">月次</label></div>
<div class="metric-btns"><button type="button" data-metric="tokens" class="active">利用量</button><button type="button" data-metric="cost">金額</button></div>
</div>
${panels}
</div>
${SORT_SCRIPT}
${tail}</body></html>`;
}

// データ込みの単体 HTML（Python 版 build_html と同じ出力）
export function buildHtml(body, titleDate, collectedAt = null) {
  return page({
    title: `AI利用量 ${titleDate}`,
    asOf: asOfLine(collectedAt, body.last_30d.to),
    panels: buildPanels(body),
  });
}

// 日次（realtime.mjs）の見た目。Web アプリ版だけが使う
const REALTIME_CSS = `#tab-realtime:checked ~ .panel-realtime{display:block}
#tab-realtime:checked ~ .rt-bar,.cd-has-daily > #tab-custom:checked ~ .rt-bar{display:flex}
#tab-realtime:checked ~ .controls label[for='tab-realtime']{background:#1a1a1a;color:#fff;border-color:#1a1a1a}
.rt-bar{display:none;flex-wrap:wrap;align-items:center;gap:6px;margin:0 0 10px}
.rt-ranges{display:flex;gap:6px}
.rt-interval{margin-left:auto;font-size:12px;white-space:nowrap}
.rt-interval input{box-sizing:border-box;width:66px;height:28px;padding:0 4px;border:1px solid #999;border-radius:6px;background:transparent;color:inherit;font-size:16px;text-align:right}
.rt-ranges button{flex:0 1 auto;padding:5px 11px;border:1px solid #ccc;border-radius:999px;background:transparent;color:inherit;font-size:12px;cursor:pointer;white-space:nowrap}
.rt-ranges button.active{background:#1a1a1a;color:#fff;border-color:#1a1a1a}
.rt-kpis{display:flex;gap:8px}
.rt-kpis > div{flex:1;border:1px solid #ddd;border-radius:8px;padding:7px 10px;min-width:0}
.rt-kpis small{display:block;font-size:11px;color:#666}
.rt-kpis strong{font-size:20px;white-space:nowrap}
.rt-legend{display:flex;gap:4px 8px;flex-wrap:wrap;align-items:center;font-size:12px;margin:0 0 6px}
.rt-svg{display:block;touch-action:pan-y;user-select:none;-webkit-user-select:none}
[data-tsvg] svg{cursor:pointer;touch-action:pan-y;user-select:none;-webkit-user-select:none}
.rt-svg text{font-size:10px;fill:#666}
.rt-svg line{stroke:#e5e5e5}
.rt-svg .hit{fill:transparent;cursor:pointer}
.rt-svg .sel{fill:#000;opacity:.09}
.rt-note{font-size:12px;color:#666;margin:8px 0 0}
@media (max-width:350px){
body #as-of{font-size:12px}
}
@media (max-width:480px){
body .tab-labels{gap:5px}
body .tab-labels label,body .metric-btns button{padding:6px 10px}
body .metric-btns{white-space:nowrap}
body .metric-btns button{margin-left:4px}
.rt-bar{gap:4px}
.rt-ranges{gap:3px}
.rt-interval{font-size:11px}
.rt-interval input{width:46px;appearance:textfield;-moz-appearance:textfield}
.rt-interval input::-webkit-inner-spin-button{display:none}
.rt-ranges button{padding:5px;font-size:11px}
}
@media (prefers-color-scheme:dark){
#tab-realtime:checked ~ .controls label[for='tab-realtime'],.rt-ranges button.active{background:#fff;color:#000;border-color:#fff}
.rt-ranges button{border-color:#555}
.rt-kpis > div{border-color:#333;background:#1e1e1e}
.rt-kpis small,.rt-note{color:#aaa}
.rt-svg text{fill:#aaa}
.rt-svg line{stroke:#383838}
.rt-svg .sel{fill:#fff;opacity:.14}
}
`;

// カスタム（custom.mjs）の見た目。Web アプリ版だけが使う。
// 狭い画面では半幅の指定によらず縦1列に並べる
const CUSTOM_CSS = `#tab-custom:checked ~ .panel-custom{display:block}
#tab-custom:checked ~ .controls label[for='tab-custom']{background:#1a1a1a;color:#fff;border-color:#1a1a1a}
.panel-custom button{padding:5px 12px;border:1px solid #ccc;border-radius:999px;background:transparent;color:inherit;font-size:12px;cursor:pointer;white-space:nowrap}
.panel-custom button.active{background:#1a1a1a;color:#fff;border-color:#1a1a1a}
.panel-custom button:disabled{opacity:.35;cursor:default}
.cd-parts p{margin:0;font-size:12px;color:#666}
.cd-parts{border:1px dashed #bbb;border-radius:8px;padding:8px 12px;margin:0 0 12px}
.cd-parts > div{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin:6px 0}
.cd-parts b{font-size:12px;width:2.6em}
.cd-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;align-items:start}
.cd-tile{min-width:0}
.cd-wide{grid-column:1/-1}
.cd-tile .seg{margin:4px 0}
.cd-head{display:flex;align-items:center;gap:6px;min-height:20px;font-size:12px;color:#666}
.cd-head > span:first-of-type{margin-right:auto}
.cd-head button{padding:4px 10px}
.cd-grip{cursor:grab;touch-action:none;user-select:none;-webkit-user-select:none;font-size:18px;line-height:1;padding:8px 10px 8px 4px;color:#888}
.cd-editing .cd-tile{border:1px dashed #bbb;border-radius:8px;padding:4px 8px}
.cd-editing .cd-drag{opacity:.55;outline:2px solid #2563eb}
@media (max-width:640px){
.cd-grid{grid-template-columns:minmax(0,1fr)}
.panel-custom [data-cd-width]{display:none}
}
@media (prefers-color-scheme:dark){
#tab-custom:checked ~ .controls label[for='tab-custom'],.panel-custom button.active{background:#fff;color:#000;border-color:#fff}
.panel-custom button{border-color:#555}
.cd-parts p,.cd-head{color:#aaa}
.cd-parts,.cd-editing .cd-tile{border-color:#555}
}
`;

// Web アプリ版の枠。データは public/app.mjs が /api/report から取って描く
export function buildShell() {
  return page({
    title: "AI利用量",
    webApp: true,
    // Cloudflare Access の内側でも読めるよう、manifest は Cookie 付きで取得させる
    head: `<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials">
<link rel="icon" type="image/png" href="/icon-192.png">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#121212" media="(prefers-color-scheme: dark)">
<style>
#as-of{font-size:13px}
#status{display:flex;align-items:center;gap:10px;min-height:32px;font-size:13px}
#status button{padding:4px 14px;border:1px solid #999;border-radius:999px;background:transparent;color:inherit;font-size:13px;cursor:pointer}
#status button:disabled{opacity:.5}
#status button{flex:none}
#dashboard-edit{margin-left:auto}
body:not(:has(#tab-custom:checked)) #dashboard-edit{display:none}
${REALTIME_CSS}${CUSTOM_CSS}</style>
`,
    asOf: `<div id="as-of"><p>データを読み込んでいます…</p></div>
<div id="status"><button type="button" id="refresh">更新</button><span id="message" role="status"></span><button type="button" id="dashboard-edit" hidden>編集</button></div>
<noscript><p>表示には JavaScript が必要です。</p></noscript>`,
    panels: "",
    tail: `<script type="module" src="/app.mjs"></script>\n`,
  });
}
