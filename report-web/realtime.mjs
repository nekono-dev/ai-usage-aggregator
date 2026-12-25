// リアルタイム表示。直近 n 時間の利用を、モデル別の積み上げ棒で並べる。
// 棒を選ぶと、その時間帯の内訳を「モデル別利用量」と同じ横棒で表示する。
// 利用量／金額の切替は、ページ共通の操作スクリプト（data-line / data-bars /
// data-total の表示切替）に任せる。
import { GROUPS, assignColors, barRows, displayName, groupOf } from "./render.mjs";

// [時間, 棒の刻み（分）]。棒が30〜48本になるようにする
export const RANGES = [[1, 2], [3, 5], [6, 10], [12, 20], [24, 30]];
const DEFAULT_HOURS = 6;
const RANGE_KEY = "usage-report-realtime-hours";
const METRICS = [["tokens", "total_tokens"], ["cost", "api_equivalent_cost_usd"]];
const HEIGHT = 190;
const LEFT = 38;
const TOP = 8;
const BOTTOM = 20;

const esc = (s) =>
  String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

// epoch 秒 → 日本時間の HH:MM
const hhmm = (sec) => new Date((sec + 9 * 3600) * 1000).toISOString().slice(11, 16);

function fmt(v, vkey) {
  if (vkey !== "total_tokens") return `$${v >= 100 ? v.toFixed(0) : v.toFixed(2)}`;
  if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(v >= 1e7 ? 0 : 1)}M`;
  return v >= 1e3 ? `${Math.round(v / 1e3)}K` : String(v);
}

// 目盛用。余分な小数を出さない
function fmtTick(v, vkey) {
  if (vkey !== "total_tokens") return `$${Number(v.toPrecision(3))}`;
  for (const [unit, name] of [[1e9, "B"], [1e6, "M"], [1e3, "K"]]) {
    if (v >= unit) return `${Number((v / unit).toPrecision(3))}${name}`;
  }
  return String(Number(v.toPrecision(3)));
}

function niceMax(v) {
  if (!(v > 0)) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  return [1, 2, 4, 5, 10].map((k) => k * p).find((x) => x >= v) ?? 10 * p;
}

// 1分ごとの行を、右端が「今」を含む n 本の棒へまとめる
export function toBuckets(timeline, hours, minutes) {
  const step = minutes * 60;
  const count = (hours * 60) / minutes;
  const first = (Math.floor(timeline.now / step) - count + 1) * step;
  const buckets = Array.from({ length: count }, (_, i) => ({
    start: first + i * step,
    models: new Map(),
  }));
  for (const r of timeline.rows) {
    const b = buckets[Math.floor((r.start - first) / step)];
    if (!b || !(r.total_tokens > 0)) continue;
    const m = b.models.get(r.model) ?? { total_tokens: 0, api_equivalent_cost_usd: 0 };
    for (const [, vkey] of METRICS) m[vkey] += r[vkey];
    b.models.set(r.model, m);
  }
  return buckets;
}

// 24時間分の手持ちデータに、取り直した直近分を重ねる
export function mergeTimeline(base, recent) {
  const oldest = recent.now - 24 * 3600;
  return {
    now: recent.now,
    rows: [
      ...base.rows.filter((r) => r.start >= oldest && r.start < recent.from),
      ...recent.rows,
    ],
  };
}

const sumOf = (buckets, vkey) =>
  buckets.reduce((s, b) => s + [...b.models.values()].reduce((t, m) => t + m[vkey], 0), 0);

function barsSvg(buckets, models, colorOf, vkey, width, minutes, selected) {
  const plotH = HEIGHT - TOP - BOTTOM;
  const base = TOP + plotH;
  const slot = (width - LEFT) / buckets.length;
  const max = niceMax(Math.max(...buckets.map((b) => sumOf([b], vkey))));
  const out = [];
  for (const f of [0, 0.5, 1]) {
    const y = base - plotH * f;
    out.push(
      `<line x1="${LEFT}" x2="${width}" y1="${y}" y2="${y}"/>` +
        `<text x="${LEFT - 5}" y="${y + 3.5}" text-anchor="end">${f ? fmtTick(max * f, vkey) : 0}</text>`,
    );
  }
  // 時刻の目盛は正時だけに置き、文字が重ならない間隔（時間）を選ぶ
  const hourW = (slot * 60) / minutes;
  const every = [1, 2, 3, 4, 6].find((n) => hourW * n >= 44) ?? 6;
  buckets.forEach((b, i) => {
    const x = LEFT + i * slot;
    const w = Math.max(slot - 2, 1.5);
    const jst = b.start + 9 * 3600;
    if (b.start === selected) {
      out.push(`<rect class="sel" x="${x.toFixed(2)}" y="${TOP}" width="${slot.toFixed(2)}" height="${plotH}"/>`);
    }
    if (jst % 3600 === 0 && (jst / 3600) % every === 0 && x + slot / 2 + 15 <= width) {
      out.push(`<text x="${Math.max(x + slot / 2, LEFT + 14).toFixed(2)}" y="${HEIGHT - 5}" text-anchor="middle">${hhmm(b.start)}</text>`);
    }
    let y = base;
    const present = models.filter((m) => b.models.has(m));
    present.forEach((m, k) => {
      const h = (b.models.get(m)[vkey] / max) * plotH;
      y -= h;
      const gap = k > 0 && h > 2 ? 1 : 0; // 色の境目に隙間を置く
      out.push(
        `<rect x="${(x + 1).toFixed(2)}" y="${y.toFixed(2)}" width="${w.toFixed(2)}" height="${Math.max(h - gap, 0.8).toFixed(2)}"` +
          ` fill="${colorOf[displayName(m)] ?? "#666"}"${i === buckets.length - 1 ? ' opacity=".5"' : ""}/>`,
      );
    });
    // 細い棒でも押しやすいよう、高さいっぱいを当たり判定にする
    out.push(`<rect class="hit" data-rt-start="${b.start}" x="${x.toFixed(2)}" y="0" width="${slot.toFixed(2)}" height="${HEIGHT}"/>`);
  });
  return (
    `<svg class="rt-svg" width="${width}" height="${HEIGHT}" viewBox="0 0 ${width} ${HEIGHT}" tabindex="0" role="img"` +
    ` aria-label="${minutes}分ごとの利用。左右の矢印キーで時間帯を選べます">${out.join("")}</svg>`
  );
}

function detail(buckets, selected, colorOf, minutes) {
  const b = buckets.find((x) => x.start === selected);
  if (!b) return `<p class="rt-note">棒を選ぶと、その時間帯のモデル別の内訳を表示します。右端の薄い棒は集計の途中です。</p>`;
  const title =
    `<div class="pie-title">${hhmm(b.start)}〜${hhmm(b.start + minutes * 60)} のモデル別` +
    `<span data-total="tokens">利用量</span><span data-total="cost" hidden>金額</span></div>`;
  if (!b.models.size) return `${title}<p class="rt-note">この時間帯の利用はありません。</p>`;
  const ms = [...b.models].map(([model, v]) => ({ model: esc(model), ...v }));
  // 並びは週次・月次と同じ（Claude → Codex → その他、各グループ内は多い順）
  return (
    title +
    METRICS.map(([key, vkey]) => {
      const sorted = GROUPS.flatMap((g) =>
        ms.filter((m) => groupOf(m.model) === g).sort((x, y) => y[vkey] - x[vkey]),
      );
      return `<div data-bars="${key}"${key === "tokens" ? "" : " hidden"}>${barRows(sorted, vkey, colorOf)}</div>`;
    }).join("")
  );
}

export function buildRealtime(report, { hours, selected, width }) {
  const { timeline } = report;
  const minutes = RANGES.find(([h]) => h === hours)[1];
  const buckets = toBuckets(timeline, hours, minutes);
  // 色は期間を変えても動かないよう、24時間分の全モデルで決める
  const all = [...new Set(timeline.rows.filter((r) => r.total_tokens > 0).map((r) => r.model))];
  const colorOf = assignColors(report.body, all);
  const used = new Set(buckets.flatMap((b) => [...b.models.keys()]));
  const models = GROUPS.flatMap((g) => [...used].filter((m) => groupOf(m) === g).sort());

  const both = (fn) =>
    METRICS.map(([key, vkey]) => `<span data-total="${key}"${key === "tokens" ? "" : " hidden"}>${fn(vkey)}</span>`).join("");
  const lastHour = toBuckets(timeline, 1, 1);
  const kpis = [[`直近${hours}時間`, both((v) => fmt(sumOf(buckets, v), v))]];
  if (hours !== 1) kpis.push(["直近1時間", both((v) => fmt(sumOf(lastHour, v), v))]);
  const starts = timeline.rows.filter((r) => r.total_tokens > 0).map((r) => r.start);
  kpis.push(["最後の利用", starts.length ? hhmm(Math.max(...starts)) : "なし"]);

  return (
    `<div class="rt-ranges" role="group" aria-label="表示する期間">` +
    RANGES.map(([h]) => `<button type="button" data-rt-hours="${h}" aria-pressed="${h === hours}"${h === hours ? ' class="active"' : ""}>${h}時間</button>`).join("") +
    `</div><div class="rt-kpis">${kpis.map(([k, v]) => `<div><small>${k}</small><strong>${v}</strong></div>`).join("")}</div>` +
    `<div class="chart seg"><div class="pie-title">${minutes}分ごとの` +
    `<span data-total="tokens">利用量</span><span data-total="cost" hidden>金額</span></div>` +
    (used.size
      ? `<div class="rt-legend">${models.map((m) => `<span><i style="background:${colorOf[displayName(m)]}"></i>${esc(displayName(m))}</span>`).join("")}</div>` +
        METRICS.map(([key, vkey]) => `<div data-line="${key}"${key === "tokens" ? "" : " hidden"}>${barsSvg(buckets, models, colorOf, vkey, width, minutes, selected)}</div>`).join("")
      : `<p class="rt-note">この期間の利用はありません。</p>`) +
    `</div>${used.size ? `<div class="chart seg" aria-live="polite">${detail(buckets, selected, colorOf, minutes)}</div>` : ""}`
  );
}

// ---------- ブラウザ側の状態と操作 ----------

let panel = null;
let current = null;
let selected = null; // 選択中の棒の開始時刻（epoch 秒）
let hours = DEFAULT_HOURS;
let drawn = null; // 描いた内容の控え（変化が無ければ描き直さない）
let pressing = false; // 押している間に描き直すとタップが途切れるため待つ
let waiting = false;

function draw(focusChart = false) {
  if (!current.timeline) {
    panel.innerHTML = `<p class="rt-note">直近の利用を取得できませんでした。</p>`;
    return;
  }
  // .chart の内側の余白と枠（左右 13px ずつ）を引いた幅で描く
  const width = Math.max(panel.parentElement.clientWidth - 26, 240);
  panel.innerHTML = buildRealtime(current, { hours, selected, width });
  window.applyReportState();
  if (focusChart) panel.querySelector("[data-line]:not([hidden]) .rt-svg")?.focus();
}

function moveSelection(delta) {
  const starts = [...panel.querySelectorAll("[data-line]:not([hidden]) [data-rt-start]")].map((e) => Number(e.dataset.rtStart));
  const i = starts.indexOf(selected);
  const next = i < 0 ? starts.length - 1 : Math.min(Math.max(i + delta, 0), starts.length - 1);
  selected = starts[next];
  draw(true);
}

function setup(tabs) {
  try {
    const saved = Number(localStorage.getItem(RANGE_KEY));
    if (RANGES.some(([h]) => h === saved)) hours = saved;
  } catch {
    // 保存できない環境では毎回既定の期間で始める
  }
  panel = document.createElement("div");
  panel.className = "panel panel-realtime";
  tabs.append(panel);
  panel.addEventListener("pointerdown", () => { pressing = true; });
  for (const type of ["pointerup", "pointercancel"]) {
    // click は指を離した少し後に届くため、それを待ってから描く
    window.addEventListener(type, () => {
      if (!pressing) return;
      setTimeout(() => {
        pressing = false;
        if (waiting) redraw();
      }, 50);
    });
  }
  panel.addEventListener("click", (e) => {
    const range = e.target.closest("[data-rt-hours]");
    const bar = e.target.closest("[data-rt-start]");
    if (range) {
      hours = Number(range.dataset.rtHours);
      selected = null;
      try {
        localStorage.setItem(RANGE_KEY, String(hours));
      } catch {
        // 保存できなくても表示は切り替える
      }
      draw();
      panel.querySelector(`[data-rt-hours="${hours}"]`)?.focus();
    } else if (bar) {
      const start = Number(bar.dataset.rtStart);
      selected = selected === start ? null : start; // もう一度押すと解除
      draw();
    }
  });
  panel.addEventListener("keydown", (e) => {
    if (!e.target.closest(".rt-svg")) return;
    if (e.key === "ArrowLeft") moveSelection(-1);
    else if (e.key === "ArrowRight") moveSelection(1);
    else return;
    e.preventDefault();
  });
  let lastWidth = tabs.clientWidth;
  window.addEventListener("resize", () => {
    if (tabs.clientWidth === lastWidth) return;
    lastWidth = tabs.clientWidth;
    draw();
  });
}

export function showRealtime(tabs, report) {
  current = report;
  if (!panel) setup(tabs);
  if (pressing) waiting = true;
  else redraw();
}

// 自動更新による描き直し。キーボード操作中の位置を保つ
function redraw() {
  waiting = false;
  // 棒の位置は分単位でしか動かないため、秒の違いは無視する
  const { timeline, body } = current;
  const next = JSON.stringify([timeline && [Math.floor(timeline.now / 60), timeline.rows], body]);
  if (next === drawn) return;
  drawn = next;
  const active = panel.contains(document.activeElement) ? document.activeElement : null;
  const range = active?.dataset.rtHours;
  draw(!!active?.closest(".rt-svg"));
  if (range) panel.querySelector(`[data-rt-hours="${range}"]`)?.focus();
}
