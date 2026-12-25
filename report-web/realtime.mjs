// リアルタイム表示。直近 n 時間の利用を、モデル別の積み上げ棒で並べる。
// 棒を押すか横になぞると、その時間帯の内訳を「モデル別利用量」と同じ横棒で表示する。
// 利用量／金額の切替は、ページ共通の操作スクリプト（data-line / data-bars /
// data-total の表示切替）に任せる。
import { GROUPS, assignColors, barRows, displayName, groupOf } from "./render.mjs";

// [時間, 棒の刻み（分）]。棒が36〜60本になるようにする
export const RANGES = [[1, 1], [3, 5], [6, 10], [12, 20], [24, 30]];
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

// 1分ごとの行を、右端が「今」を含む棒へまとめる。extra は左に足す本数
export function toBuckets(timeline, hours, minutes, extra = 0) {
  const step = minutes * 60;
  const count = (hours * 60) / minutes + extra;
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
// 流れ、集計途中の棒も常に全幅で見える。はみ出す棒は内側の svg が切り取る
function barsSvg(buckets, models, colorOf, vkey, width, minutes, selected, now) {
  const plotH = HEIGHT - TOP - BOTTOM;
  const base = TOP + plotH;
  const plotW = width - LEFT;
  const step = minutes * 60;
  const span = buckets.length * step; // 表示期間＋棒1本分
  const xOf = (sec) => ((sec - (now + step - span)) / span) * plotW;
  const slot = plotW / buckets.length;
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
  const jst = 9 * 3600;
  for (let t = Math.ceil((buckets[0].start + jst) / tick) * tick - jst; t <= now; t += tick) {
    const x = LEFT + xOf(t);
    if (x < LEFT + 14 || x + 15 > width) continue;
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
        `<rect x="${(x + gapX / 2).toFixed(2)}" y="${y.toFixed(2)}" width="${(slot - gapX).toFixed(2)}" height="${Math.max(h - gap, 0.8).toFixed(2)}"` +
          ` fill="${colorOf[displayName(m)] ?? "#666"}"${i === buckets.length - 1 ? ' opacity=".5"' : ""}/>`,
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
      return `<div data-bars="${key}"${key === "tokens" ? "" : " hidden"}>${barRows(sorted, vkey, colorOf)}</div>`;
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

export function buildRealtime(report, { hours, selected, width }) {
  const { timeline } = report;
  const { minutes, buckets, colorOf } = chartData(report, hours);
  const inRange = toBuckets(timeline, hours, 1);
  const used = new Set(buckets.flatMap((b) => [...b.models.keys()]));
  const models = GROUPS.flatMap((g) => [...used].filter((m) => groupOf(m) === g).sort());

  const both = (fn) =>
    METRICS.map(([key, vkey]) => `<span data-total="${key}"${key === "tokens" ? "" : " hidden"}>${fn(vkey)}</span>`).join("");
  const lastHour = toBuckets(timeline, 1, 1);
  const kpis = [[`直近${hours}時間`, both((v) => fmt(sumOf(inRange, v), v))]];
  if (hours !== 1) kpis.push(["直近1時間", both((v) => fmt(sumOf(lastHour, v), v))]);
  const starts = timeline.rows.filter((r) => r.total_tokens > 0).map((r) => r.start);
  kpis.push(["最後の利用", starts.length ? hhmm(Math.max(...starts)) : "なし"]);

  return (
    `<div class="rt-kpis">${kpis.map(([k, v]) => `<div><small>${k}</small><strong>${v}</strong></div>`).join("")}</div>` +
    `<div class="chart seg"><div class="pie-title">${minutes}分ごとの` +
    `<span data-total="tokens">利用量</span><span data-total="cost" hidden>金額</span></div>` +
    (used.size
      ? `<div class="rt-legend">${models.map((m) => `<span><i style="background:${colorOf[displayName(m)]}"></i>${esc(displayName(m))}</span>`).join("")}</div>` +
        METRICS.map(([key, vkey]) => `<div data-line="${key}"${key === "tokens" ? "" : " hidden"}>${barsSvg(buckets, models, colorOf, vkey, width, minutes, selected, timeline.now)}</div>`).join("")
      : `<p class="rt-note">この期間の利用はありません。</p>`) +
    `</div>${used.size ? `<div class="chart seg rt-detail" aria-live="polite">${detail(buckets, selected, colorOf, minutes)}</div>` : ""}`
  );
}

// ---------- ブラウザ側の状態と操作 ----------

let panel = null;
let view = null; // 更新のたびに描き直す部分。操作の列は入力が途切れないよう外に置く
let current = null;
let selected = null; // 選択中の棒の開始時刻（epoch 秒）
let hours = DEFAULT_HOURS;
let drawn = null; // 描いた内容の控え（変化が無ければ描き直さない）
let pressing = false; // 押している間に描き直すとタップが途切れるため待つ
let waiting = false;
let shown = null; // いま画面に描かれているデータ（押している間の current より古いことがある）
let scrub = null; // グラフを押してから離すまでの状態。active はなぞり始めたか
let scrubbed = false; // なぞった直後の click を棒の選択として扱わないための印
const SCRUB_PX = 4; // これより横に動いたら、タップではなくなぞる操作とみなす

// .chart の内側の余白と枠（左右 13px ずつ）を引いた幅で描く
const chartWidth = () => Math.max(panel.parentElement.clientWidth - 26, 240);

function draw(focusChart = false) {
  panel.querySelectorAll("[data-rt-hours]").forEach((b) => {
    const on = Number(b.dataset.rtHours) === hours;
    b.classList.toggle("active", on);
    b.setAttribute("aria-pressed", String(on));
  });
  if (!current) return;
  if (!current.timeline) {
    view.innerHTML = `<p class="rt-note">直近の利用を取得できませんでした。</p>`;
    return;
  }
  shown = current;
  view.innerHTML = buildRealtime(current, { hours, selected, width: chartWidth() });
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

// 指の位置の棒を選ぶ。触れているグラフを差し替えると操作が途切れるため、
// 選択の目印と内訳だけを書き換える
function selectAt(clientX) {
  const svg = view.querySelector("[data-line]:not([hidden]) .rt-svg");
  const first = svg?.querySelector("[data-rt-start]");
  if (!first) return;
  const slot = Number(first.getAttribute("width"));
  const left = svg.getBoundingClientRect().left + LEFT + Number(first.getAttribute("x"));
  const { buckets, colorOf, minutes } = scrub.data;
  const i = Math.min(Math.max(Math.floor((clientX - left) / slot), 0), buckets.length - 1);
  if (buckets[i].start === selected) return;
  selected = buckets[i].start;
  view.querySelectorAll(".rt-svg").forEach((el) => {
    const hit = el.querySelector(`[data-rt-start="${selected}"]`);
    const mark = el.querySelector(".sel");
    for (const name of ["x", "width"]) mark.setAttribute(name, hit.getAttribute(name));
  });
  const box = view.querySelector(".rt-detail");
  // 内訳の行数が減ってページが縮み、グラフが指の下で動くのを防ぐ
  box.style.minHeight = `${box.offsetHeight}px`;
  box.innerHTML = detail(buckets, selected, colorOf, minutes);
  box.querySelectorAll("[data-total],[data-bars]").forEach((el) => {
    el.hidden = (el.dataset.total ?? el.dataset.bars) !== window.curMetric;
  });
  window.relayoutBars();
}

function mountScrub() {
  view.addEventListener("pointerdown", (e) => {
    if (!e.isPrimary) return;
    scrubbed = false;
    if (e.button !== 0 || !e.target.closest(".rt-svg")) return;
    scrub = { id: e.pointerId, x: e.clientX, y: e.clientY, active: false, data: null };
  });
  // グラフの外へ指がはみ出しても追えるよう window で受ける
  window.addEventListener("pointermove", (e) => {
    if (!scrub || e.pointerId !== scrub.id) return;
    if (!scrub.active) {
      const dx = Math.abs(e.clientX - scrub.x);
      if (dx < SCRUB_PX || dx < Math.abs(e.clientY - scrub.y)) return;
      scrub.active = scrubbed = true;
      scrub.data = chartData(shown, hours);
    }
    selectAt(e.clientX);
  });
  for (const type of ["pointerup", "pointercancel"]) {
    window.addEventListener(type, (e) => {
      if (e.pointerId === scrub?.id) scrub = null;
    });
  }
}

// 枠と操作の列を置く。データが届く前に1回だけ呼ぶ
export function mountRealtime(tabs) {
  try {
    const saved = Number(localStorage.getItem(RANGE_KEY));
    if (RANGES.some(([h]) => h === saved)) hours = saved;
  } catch {
    // 保存できない環境では毎回既定の期間で始める
  }
  panel = document.createElement("div");
  panel.className = "panel panel-realtime";
  panel.innerHTML =
    `<div class="rt-bar"><div class="rt-ranges" role="group" aria-label="表示する期間">` +
    RANGES.map(([h]) => `<button type="button" data-rt-hours="${h}">${h}時間</button>`).join("") +
    `</div><label class="rt-interval">更新 <input type="number" id="interval" aria-label="更新間隔（秒）" inputmode="numeric" min="1" max="3600" step="1"> 秒</label></div>` +
    `<div class="rt-view"></div>`;
  view = panel.querySelector(".rt-view");
  tabs.append(panel);
  mountScrub();
  panel.addEventListener("pointerdown", () => { pressing = true; });
  for (const type of ["pointerup", "pointercancel"]) {
    // click は指を離した少し後に届くため、それを待ってから描く
    window.addEventListener(type, () => {
      if (!pressing) return;
      setTimeout(() => {
        if (scrub) return; // すぐに次の操作が始まっていれば、その終わりまで待つ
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
    } else if (bar && !scrubbed) {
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
  draw();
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
  const onChart = !!document.activeElement?.closest(".rt-svg");
  if (next === drawn) {
    // 数字は変わらないので、時間の経過に合わせてグラフだけを流す
    if (timeline) slide(onChart);
    return;
  }
  drawn = next;
  draw(onChart);
}

function slide(focusChart) {
  shown = current;
  const next = document.createElement("div");
  next.innerHTML = buildRealtime(current, { hours, selected, width: chartWidth() });
  const charts = next.querySelectorAll(".rt-svg");
  view.querySelectorAll(".rt-svg").forEach((svg, i) => svg.replaceWith(charts[i]));
  if (focusChart) view.querySelector("[data-line]:not([hidden]) .rt-svg")?.focus();
}
