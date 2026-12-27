// モデル別推移（週次・月次）の日付選択。折れ線を押すか横になぞると、
// 下の「モデル別利用量／金額」を、期間の合計からその日の内訳へ切り替える。
// もう一度押すか、グラフの枠の外を押すと期間の合計へ戻る。Web アプリ版だけの機能。
// カスタムに置いた同じ期間のグラフとは、選択中の日付を共有する。
import { PERIODS, TREND_BOX, modelBars, assignColors } from "./render.mjs";
import { holdHeight, mountScrub, onTap, releaseHeight, setDetail } from "./scrub.mjs";

const CHART = "[data-tsvg] svg";
const { W, H, L, R, T, B } = TREND_BOX;

let tabs = null;
let body = null;
let gesture = null;
const selected = {}; // 期間ごとの選択中の日付（未選択なら null）

// その期間のグラフが入る場所（週次・月次のタブと、カスタムに置いた分）
const scopeOf = (key) =>
  `.panel-${PERIODS.find(([k]) => k === key)[2]}, .cd-tile[data-period="${key}"]`;
const findAll = (key, selector) =>
  [...tabs.querySelectorAll(scopeOf(key))].flatMap((el) => [...el.querySelectorAll(selector)]);
const keyOf = (chart) => PERIODS.find(([key]) => chart.closest(scopeOf(key)))[0];
const datesOf = (key) => body[key].by_day.map((d) => d.date);
const xOf = (i, n) => L + (n === 1 ? (W - L - R) / 2 : (i * (W - L - R)) / (n - 1));

// 横位置にいちばん近い日付
function dateAt(chart, clientX) {
  const dates = datesOf(keyOf(chart));
  const rect = chart.getBoundingClientRect();
  const x = ((clientX - rect.left) / rect.width) * W;
  const i = Math.round(((x - L) / (W - L - R)) * (dates.length - 1));
  return dates[Math.min(Math.max(i, 0), dates.length - 1)];
}

function detailHtml(key) {
  const date = selected[key];
  const colorOf = assignColors(body);
  if (!date) return modelBars(body[key], colorOf);
  const by_model = Object.entries(body.by_day_models[date] ?? {}).map(([model, v]) => ({ model, ...v }));
  const label = `${date.slice(5).replace("-", "/")} の`;
  return (
    modelBars({ by_model }, colorOf, label) ||
    `<div class="pie-title">${label}モデル別利用量</div><p class="rt-note">この日の利用はありません。</p>`
  );
}

function select(key, date) {
  selected[key] = date;
  const dates = datesOf(key);
  const x = date ? xOf(dates.indexOf(date), dates.length) : 0;
  // 系列や指標を切り替えても残るよう、隠れているグラフの目印も動かす
  findAll(key, ".tmark").forEach((mark) => {
    mark.setAttribute("x1", x);
    mark.setAttribute("x2", x);
    mark.setAttribute("visibility", date ? "visible" : "hidden");
  });
  for (const box of findAll(key, "[data-tdetail]")) setDetail(box, detailHtml(key));
  window.applyLegend?.(); // 内訳の行にも凡例の選択を反映する
}

// 週次・月次・カスタムのグラフを描いた直後に呼ぶ。選択中の日付を反映する
export function applyTrend(newBody) {
  body = newBody;
  for (const [key] of PERIODS) {
    // カスタムだけを描き直したときは、目印を付け済みのグラフを飛ばす
    const charts = findAll(key, CHART).filter((chart) => !chart.querySelector(".tmark"));
    if (!charts.length) continue;
    charts.forEach((chart) => {
      chart.setAttribute("tabindex", "0");
      chart.setAttribute("aria-label", "モデル別推移。左右の矢印キーで日付を選べます");
      chart.insertAdjacentHTML(
        "beforeend",
        `<line class="tmark" y1="${T}" y2="${H - B}" stroke="currentColor" stroke-opacity=".5" stroke-width="1.5" visibility="hidden"/>`,
      );
    });
    for (const box of findAll(key, "[data-tdetail]")) box.setAttribute("aria-live", "polite");
    if (selected[key] && datesOf(key).includes(selected[key])) select(key, selected[key]);
    else selected[key] = null;
  }
}

// 操作中は、グラフの差し替えを待つ
export const trendPressed = () => gesture.pressed();

export function mountTrend(root) {
  tabs = root;
  const boxOf = (chart) => chart.closest(".chart").querySelector("[data-tdetail]");
  gesture = mountScrub(tabs, CHART, {
    start: () => {},
    move(chart, clientX) {
      const key = keyOf(chart);
      const date = dateAt(chart, clientX);
      if (date === selected[key]) return;
      holdHeight(boxOf(chart));
      select(key, date);
    },
    end: (chart) => releaseHeight(boxOf(chart)),
  });
  tabs.addEventListener("click", (e) => {
    const chart = e.target.closest(CHART);
    if (!chart || gesture.dragged()) return;
    const key = keyOf(chart);
    const date = dateAt(chart, e.clientX);
    select(key, date === selected[key] ? null : date); // もう一度押すと解除
  });
  onTap((target) => {
    const chart = target.closest(".chart")?.querySelector(CHART);
    const inside = chart && keyOf(chart);
    const keys = PERIODS.map(([key]) => key).filter((key) => selected[key] && key !== inside);
    return () => keys.forEach((key) => select(key, null));
  });
  tabs.addEventListener("keydown", (e) => {
    const chart = e.target.closest(CHART);
    const delta = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (!chart || !delta) return;
    e.preventDefault();
    const key = keyOf(chart);
    const dates = datesOf(key);
    const i = dates.indexOf(selected[key]);
    select(key, dates[i < 0 ? dates.length - 1 : Math.min(Math.max(i + delta, 0), dates.length - 1)]);
  });
}
