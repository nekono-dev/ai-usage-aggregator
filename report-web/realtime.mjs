// 日次。今日（日本時間0時から）または直近 n 時間の利用を、モデル別の積み上げ棒で並べる。
// 棒を押すか横になぞると、その時間帯の内訳を「モデル別利用量」と同じ横棒で表示する。
// もう一度押すか、グラフと内訳の枠の外を押すと選択を解除する。
// 描く先は .rt-view で、日次タブのほかカスタムにも置ける。期間と選択は共有する。
// 利用量／金額の切替は、ページ共通の操作スクリプト（data-line / data-bars /
// data-total の表示切替）に任せる。凡例は複数選択で、選んだモデル以外を
// 薄くする（共通の凡例選択、data-legend-root="realtime"）。内訳の行も
// 同じ選択で薄くなる。
import { GROUPS, assignColors, barRows, displayName, groupOf, legendClear, legendItem } from "./render.mjs";
import { holdHeight, mountScrub, onTap, releaseHeight, setDetail } from "./scrub.mjs";
import { getLayout, patchLayout } from "./layout.mjs";

const TODAY = "today";
const JST = 9 * 3600;
const DAY = 24 * 3600;
// [時間（または今日）, 棒の刻み（分）]。棒が36〜60本になるようにする
export const RANGES = [[TODAY, 30], [1, 1], [3, 5], [6, 10], [12, 20], [24, 30]];
const DEFAULT_HOURS = 6;
const METRICS = [["tokens", "total_tokens"], ["cost", "api_equivalent_cost_usd"]];
const HEIGHT = 190;
const LEFT = 38;
const TOP = 8;
const BOTTOM = 20;

const esc = (s) =>
  String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

// epoch 秒 → 日本時間の HH:MM
const hhmm = (sec) => new Date((sec + JST) * 1000).toISOString().slice(11, 16);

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

// 日本時間でその日の0時（epoch 秒）
const midnight = (sec) => Math.floor((sec + JST) / DAY) * DAY - JST;

// 1分ごとの行を、右端が「今」を含む棒へまとめる。extra は左に足す本数で、
// 0時から始まる「今日」には足さない
export function toBuckets(timeline, hours, minutes, extra = 0) {
  const step = minutes * 60;
  const last = Math.floor(timeline.now / step) * step;
  const first =
    hours === TODAY ? midnight(timeline.now) : last - ((hours * 60) / minutes + extra - 1) * step;
  const count = (last - first) / step + 1;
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

// 手持ちのデータに、取り直した直近分を重ねる。左端に半分だけ見える棒の
// 分も要るため、最長の表示期間より1時間長く持つ
export function mergeTimeline(base, recent) {
  const oldest = recent.now - 25 * 3600;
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

// 横軸は時刻そのもので、右端を「今＋棒1本分」に置く。更新のたびに全体が左へ
// 流れ、集計途中の棒も常に全幅で見える。はみ出す棒は内側の svg が切り取る。
// 「今日」だけは0時〜24時で固定し、流さない
function barsSvg(buckets, models, colorOf, vkey, width, { minutes, hours, selected, now }) {
  const plotH = HEIGHT - TOP - BOTTOM;
  const base = TOP + plotH;
  const plotW = width - LEFT;
  const step = minutes * 60;
  const fixed = hours === TODAY;
  const span = fixed ? DAY : buckets.length * step; // 流すときは表示期間＋棒1本分
  const from = fixed ? buckets[0].start : now + step - span;
  const xOf = (sec) => ((sec - from) / span) * plotW;
  const slot = (step / span) * plotW;
  const gapX = Math.min(2, slot * 0.25);
  const max = niceMax(Math.max(...buckets.map((b) => sumOf([b], vkey))));
  const out = [];
  for (const f of [0, 0.5, 1]) {
    const y = base - plotH * f;
    out.push(
      `<line x1="${LEFT}" x2="${width}" y1="${y}" y2="${y}"/>` +
        `<text x="${LEFT - 5}" y="${y + 3.5}" text-anchor="end">${f ? fmtTick(max * f, vkey) : 0}</text>`,
    );
  }
  // 時刻の目盛は、文字が重ならない切りのよい間隔（分）で置く
  const tick = 60 * ([15, 30, 60, 120, 180, 240].find((m) => ((m * 60) / span) * plotW >= 44) ?? 360);
  const end = fixed ? from + span : now;
  for (let t = Math.ceil((buckets[0].start + JST) / tick) * tick - JST; t <= end; t += tick) {
    const x = LEFT + xOf(t);
    if (x < LEFT + (fixed ? 0 : 14) || x + 15 > width) continue;
    out.push(`<text x="${x.toFixed(2)}" y="${HEIGHT - 5}" text-anchor="middle">${hhmm(t)}</text>`);
  }
  out.push(`<svg x="${LEFT}" y="0" width="${plotW}" height="${HEIGHT}">`);
  // 選択中の目印。指でなぞる間は、これだけを動かす（未選択なら幅0）
  const hasSel = buckets.some((b) => b.start === selected);
  out.push(
    `<rect class="sel" x="${hasSel ? xOf(selected).toFixed(2) : 0}" y="${TOP}" width="${hasSel ? slot.toFixed(2) : 0}" height="${plotH}"/>`,
  );
  buckets.forEach((b, i) => {
    const x = xOf(b.start);
    let y = base;
    const present = models.filter((m) => b.models.has(m));
    present.forEach((m, k) => {
      const h = (b.models.get(m)[vkey] / max) * plotH;
      y -= h;
      const gap = k > 0 && h > 2 ? 1 : 0; // 色の境目に隙間を置く
      out.push(
        `<rect data-legend-series="${esc(m)}" x="${(x + gapX / 2).toFixed(2)}" y="${y.toFixed(2)}" width="${(slot - gapX).toFixed(2)}" height="${Math.max(h - gap, 0.8).toFixed(2)}"` +
          ` fill="${colorOf[displayName(m)] ?? "#666"}"${i === buckets.length - 1 ? ' style="opacity:.5"' : ""}/>`,
      );
    });
    // 細い棒でも押しやすいよう、高さいっぱいを当たり判定にする
    out.push(`<rect class="hit" data-rt-start="${b.start}" x="${x.toFixed(2)}" y="0" width="${slot.toFixed(2)}" height="${HEIGHT}"/>`);
  });
  out.push("</svg>");
  return (
    `<svg class="rt-svg" width="${width}" height="${HEIGHT}" viewBox="0 0 ${width} ${HEIGHT}" tabindex="0" role="img"` +
    ` aria-label="${minutes}分ごとの利用。左右の矢印キーで時間帯を選べます">${out.join("")}</svg>`
  );
}

function detail(buckets, selected, colorOf, minutes) {
  const b = buckets.find((x) => x.start === selected);
  if (!b) return `<p class="rt-note">棒を押すか横になぞると、その時間帯のモデル別の内訳を表示します。右端の薄い棒は集計の途中です。</p>`;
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
      return `<div data-bars="${key}"${key === "tokens" ? "" : " hidden"}>${barRows(sorted, vkey, colorOf, true)}</div>`;
    }).join("")
  );
}

// グラフと内訳の両方が使う、棒と色の組
function chartData({ timeline, body }, hours) {
  const minutes = RANGES.find(([h]) => h === hours)[1];
  // 色は期間を変えても動かないよう、手持ちの全モデルで決める
  const all = [...new Set(timeline.rows.filter((r) => r.total_tokens > 0).map((r) => r.model))];
  return {
    minutes,
    buckets: toBuckets(timeline, hours, minutes, 1),
    colorOf: assignColors(body, all),
  };
}

// parts は描く部品。"kpis"（合計）、"bars"（棒グラフと内訳）、省くと両方
export function buildRealtime(report, { hours, selected, width, parts = "" }) {
  const { timeline } = report;
  const { minutes, buckets, colorOf } = chartData(report, hours);
  const inRange = toBuckets(timeline, hours, 1);
  const used = new Set(buckets.flatMap((b) => [...b.models.keys()]));
  const models = GROUPS.flatMap((g) => [...used].filter((m) => groupOf(m) === g).sort());

  const both = (fn) =>
    METRICS.map(([key, vkey]) => `<span data-total="${key}"${key === "tokens" ? "" : " hidden"}>${fn(vkey)}</span>`).join("");
  const lastHour = toBuckets(timeline, 1, 1);
  const kpis = [[hours === TODAY ? "今日" : `直近${hours}時間`, both((v) => fmt(sumOf(inRange, v), v))]];
  if (hours !== 1) kpis.push(["直近1時間", both((v) => fmt(sumOf(lastHour, v), v))]);
  const starts = timeline.rows.filter((r) => r.total_tokens > 0).map((r) => r.start);
  kpis.push(["最後の利用", starts.length ? hhmm(Math.max(...starts)) : "なし"]);

  const kpisHtml = `<div class="rt-kpis">${kpis.map(([k, v]) => `<div><small>${k}</small><strong>${v}</strong></div>`).join("")}</div>`;
  if (parts === "kpis") return kpisHtml;
  return (
    (parts === "bars" ? "" : kpisHtml) +
    `<div data-legend-root="realtime"><div class="chart seg"><div class="pie-title">${minutes}分ごとの` +
    `<span data-total="tokens">利用量</span><span data-total="cost" hidden>金額</span></div>` +
    (used.size
      ? `<div class="rt-legend">${models.map((m) => legendItem(esc(m), colorOf[displayName(m)], esc(displayName(m)))).join("")}${legendClear()}</div>` +
        METRICS.map(([key, vkey]) => `<div data-line="${key}"${key === "tokens" ? "" : " hidden"}>${barsSvg(buckets, models, colorOf, vkey, width, { minutes, hours, selected, now: timeline.now })}</div>`).join("")
      : `<p class="rt-note">この期間の利用はありません。</p>`) +
    `</div>${used.size ? `<div class="chart seg rt-detail" aria-live="polite">${detail(buckets, selected, colorOf, minutes)}</div>` : ""}</div>`
  );
}

// ---------- ブラウザ側の状態と操作 ----------

let tabs = null;
let current = null;
let selected = null; // 選択中の棒の開始時刻（epoch 秒）
let hours = DEFAULT_HOURS;
let drawn = null; // 描いた内容の控え（変化が無ければ描き直さない）
let pressing = false; // 押している間に描き直すとタップが途切れるため待つ
let waiting = false;
let shown = null; // いま画面に描かれているデータ（押している間の current より古いことがある）
let scrubData = null; // なぞっている間に使う棒と色

// 更新のたびに描き直す部分。操作の列は入力が途切れないよう外に置く
const views = () => tabs.querySelectorAll(".rt-view");

const build = (view) =>
  buildRealtime(current, {
    hours,
    selected,
    // .chart の内側の余白と枠（左右 13px ずつ）を引いた幅で描く。隠れている
    // 間は幅を測れないため仮の幅で描き、タブを開いたときに描き直す
    width: Math.max((view.clientWidth || tabs.clientWidth) - 26, 240),
    parts: view.dataset.rtParts,
  });

const focusChart = (view) => view?.querySelector("[data-line]:not([hidden]) .rt-svg")?.focus();
const focusedView = () => document.activeElement?.closest(".rt-svg")?.closest(".rt-view");

// カスタムに置く部品の入れ物。中身は drawRealtime が描く
export const realtimePart = (part) => `<div class="rt-view" data-rt-parts="${part}"></div>`;

// 描き直す。focusIn を渡すと、その中のグラフへキーボードの操作位置を戻す
export function drawRealtime(focusIn = null) {
  tabs.querySelectorAll("[data-rt-hours]").forEach((b) => {
    const on = b.dataset.rtHours === String(hours);
    b.classList.toggle("active", on);
    b.setAttribute("aria-pressed", String(on));
  });
  if (!current) return;
  if (!current.timeline) {
    for (const view of views()) view.innerHTML = `<p class="rt-note">直近の利用を取得できませんでした。</p>`;
    return;
  }
  shown = current;
  for (const view of views()) view.innerHTML = build(view);
  window.applyReportState();
  focusChart(focusIn);
}

function moveSelection(svg, delta) {
  const starts = [...svg.querySelectorAll("[data-rt-start]")].map((e) => Number(e.dataset.rtStart));
  const i = starts.indexOf(selected);
  const next = i < 0 ? starts.length - 1 : Math.min(Math.max(i + delta, 0), starts.length - 1);
  selected = starts[next];
  drawRealtime(svg.closest(".rt-view"));
}

// 指の位置の棒を選ぶ。触れているグラフを差し替えると操作が途切れるため、
// 選択の目印と内訳だけを書き換える
function selectAt(svg, clientX) {
  const first = svg.querySelector("[data-rt-start]");
  const slot = Number(first.getAttribute("width"));
  const left = svg.getBoundingClientRect().left + LEFT + Number(first.getAttribute("x"));
  const { buckets, colorOf, minutes } = scrubData;
  const i = Math.min(Math.max(Math.floor((clientX - left) / slot), 0), buckets.length - 1);
  if (buckets[i].start === selected) return;
  selected = buckets[i].start;
  tabs.querySelectorAll(".rt-svg").forEach((el) => {
    const hit = el.querySelector(`[data-rt-start="${selected}"]`);
    const mark = el.querySelector(".sel");
    for (const name of ["x", "width"]) mark.setAttribute(name, hit.getAttribute(name));
  });
  tabs.querySelectorAll(".rt-detail").forEach((box) => {
    holdHeight(box);
    setDetail(box, detail(buckets, selected, colorOf, minutes));
  });
  window.applyLegend?.();
}

const parseRange = (value) => RANGES.find(([h]) => String(h) === value)?.[0];

// 他の端末で変えた表示期間を差し替える
export function applyRealtimeHours(value) {
  const next = parseRange(String(value ?? ""));
  if (next === undefined || next === hours) return;
  hours = next;
  selected = null;
  if (tabs) drawRealtime();
}

// 枠と操作の列を置く。操作の列（期間と更新間隔）はカスタムと共用するため、
// タブのすぐ下に1つだけ置く。データが届く前に1回だけ呼ぶ
export function mountRealtime(root) {
  tabs = root;
  hours = parseRange(String(getLayout().realtimeHours ?? "")) ?? hours;
  const panel = document.createElement("div");
  panel.className = "panel panel-realtime";
  panel.innerHTML = `<div class="rt-view"></div>`;
  tabs.querySelector(".controls").insertAdjacentHTML(
    "afterend",
    `<div class="rt-bar"><div class="rt-ranges" role="group" aria-label="表示する期間">` +
      RANGES.map(([h]) => `<button type="button" data-rt-hours="${h}">${h === TODAY ? "今日" : `${h}時間`}</button>`).join("") +
      `</div><label class="rt-interval">更新 <input type="number" id="interval" aria-label="更新間隔（秒）" inputmode="numeric" min="1" max="3600" step="1"> 秒</label></div>`,
  );
  tabs.append(panel);
  const gesture = mountScrub(tabs, ".rt-svg", {
    start: () => { scrubData = chartData(shown, hours); },
    move: selectAt,
    end: () => tabs.querySelectorAll(".rt-detail").forEach(releaseHeight),
  });
  tabs.addEventListener("pointerdown", (e) => {
    if (e.target.closest(".rt-view")) pressing = true;
  });
  onTap((target) => {
    // 棒グラフと、その内訳の枠の中は対象外
    if (selected === null || target.closest(".rt-view .chart")) return null;
    return () => {
      selected = null;
      drawRealtime();
    };
  });
  for (const type of ["pointerup", "pointercancel"]) {
    // click は指を離した少し後に届くため、それを待ってから描く
    window.addEventListener(type, () => {
      if (!pressing) return;
      setTimeout(() => {
        if (gesture.pressed()) return; // すぐに次の操作が始まっていれば、その終わりまで待つ
        pressing = false;
        if (waiting) redraw();
      }, 50);
    });
  }
  tabs.addEventListener("click", (e) => {
    const range = e.target.closest("[data-rt-hours]");
    const bar = e.target.closest("[data-rt-start]");
    if (range) {
      hours = parseRange(range.dataset.rtHours);
      selected = null;
      patchLayout({ realtimeHours: hours });
      drawRealtime();
    } else if (bar && !gesture.dragged()) {
      const start = Number(bar.dataset.rtStart);
      selected = selected === start ? null : start; // もう一度押すと解除
      drawRealtime();
    }
  });
  tabs.addEventListener("keydown", (e) => {
    const svg = e.target.closest(".rt-svg");
    const delta = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (!svg || !delta) return;
    moveSelection(svg, delta);
    e.preventDefault();
  });
  let lastWidth = tabs.clientWidth;
  window.addEventListener("resize", () => {
    if (tabs.clientWidth === lastWidth) return;
    lastWidth = tabs.clientWidth;
    drawRealtime();
  });
  document.addEventListener("change", (e) => {
    if (e.target.name === "period") drawRealtime();
  });
  drawRealtime();
}

export function showRealtime(report) {
  current = report;
  if (pressing) waiting = true;
  else redraw();
}

// 自動更新による描き直し。キーボード操作中の位置を保つ
function redraw() {
  waiting = false;
  const { timeline, body } = current;
  const next = JSON.stringify([timeline && [Math.floor(timeline.now / 60), timeline.rows], body]);
  const focused = focusedView();
  if (next === drawn) {
    // 数字は変わらないので、時間の経過に合わせてグラフだけを流す
    if (timeline) slide(focused);
    return;
  }
  drawn = next;
  drawRealtime(focused);
}

function slide(focused) {
  shown = current;
  for (const view of views()) {
    const next = document.createElement("div");
    next.innerHTML = build(view);
    const charts = next.querySelectorAll(".rt-svg");
    view.querySelectorAll(".rt-svg").forEach((svg, i) => svg.replaceWith(charts[i]));
  }
  window.applyLegend?.();
  focusChart(focused);
}
