// モデル別推移（週次・月次）の日付選択。折れ線を押すか横になぞると、
// 下の「モデル別利用量／金額」を、期間の合計からその日の内訳へ切り替える。
// もう一度押すと期間の合計へ戻る。Web アプリ版だけの機能。
import { TREND_BOX, modelBars, assignColors } from "./render.mjs";
import { holdHeight, mountScrub, releaseHeight, setDetail } from "./scrub.mjs";

const CHART = "[data-tsvg] svg";
const { W, H, L, R, T, B } = TREND_BOX;
const PANELS = [["last_7d", "weekly"], ["last_30d", "monthly"]];

let tabs = null;
let body = null;
let gesture = null;
const selected = {}; // 期間ごとの選択中の日付（未選択なら null）

const panelOf = (key) => tabs.querySelector(`.panel-${PANELS.find(([k]) => k === key)[1]}`);
const keyOf = (chart) => PANELS.find(([, id]) => chart.closest(`.panel-${id}`))[0];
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
  const panel = panelOf(key);
  const dates = datesOf(key);
  const x = date ? xOf(dates.indexOf(date), dates.length) : 0;
  // 系列や指標を切り替えても残るよう、隠れているグラフの目印も動かす
  panel.querySelectorAll(".tmark").forEach((mark) => {
    mark.setAttribute("x1", x);
    mark.setAttribute("x2", x);
    mark.setAttribute("visibility", date ? "visible" : "hidden");
  });
  setDetail(panel.querySelector("[data-tdetail]"), detailHtml(key));
}

// 週次・月次のグラフを描いた直後に呼ぶ。選択中の日付を反映する
export function applyTrend(newBody) {
  body = newBody;
  for (const [key] of PANELS) {
    const charts = panelOf(key).querySelectorAll(CHART);
    if (!charts.length) continue;
    charts.forEach((chart) => {
      chart.setAttribute("tabindex", "0");
      chart.setAttribute("aria-label", "モデル別推移。左右の矢印キーで日付を選べます");
      chart.insertAdjacentHTML(
        "beforeend",
        `<line class="tmark" y1="${T}" y2="${H - B}" stroke="currentColor" stroke-opacity=".5" stroke-width="1.5" visibility="hidden"/>`,
      );
    });
    panelOf(key).querySelector("[data-tdetail]").setAttribute("aria-live", "polite");
    if (selected[key] && datesOf(key).includes(selected[key])) select(key, selected[key]);
    else selected[key] = null;
  }
}

// 操作中は、グラフの差し替えを待つ
export const trendPressed = () => gesture.pressed();

export function mountTrend(root) {
  tabs = root;
  const boxOf = (chart) => panelOf(keyOf(chart)).querySelector("[data-tdetail]");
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
