// カスタム。日次・週次・月次のグラフから好きなものを選び、1画面に並べる。
// 配置（並び順と幅）はサーバ側へ保存し、端末をまたいで共有する。
// グラフの中身は render.mjs / realtime.mjs のものをそのまま使い、
// 日付や時間帯の選択は各タブと共有する。
import { PERIODS, buildPart } from "./render.mjs";
import { realtimePart } from "./realtime.mjs";
import { getLayout, patchLayout } from "./layout.mjs";

const DAILY = "today"; // 日次の部品の期間名。週次・月次は PERIODS のキーを使う
// [部品, 表示名, 追加した直後に全幅にするか]
const DAILY_PARTS = [["kpis", "合計", true], ["bars", "時間帯別", true]];
const PERIOD_PARTS = [
  ["trend", "モデル別推移", true],
  ["models", "モデル別利用量", false],
  ["unitprice", "モデル別単価", false],
  ["daily", "日次推移", false],
  ["share", "利用割合", false],
];
const GROUPS = [
  [DAILY, "日次", DAILY_PARTS],
  ...PERIODS.map(([key, label]) => [key, label, PERIOD_PARTS]),
];
// 部品の一覧。id は「期間:部品」で、同じ部品は1つだけ置ける
const CATALOG = new Map(
  GROUPS.flatMap(([period, label, parts]) =>
    parts.map(([part, name, wide]) => [`${period}:${part}`, { period, label, part, name, wide }]),
  ),
);
// 部品IDの一覧。サーバ側の検証（app/main.py）と対応させる
export const CUSTOM_CATALOG_IDS = [...CATALOG.keys()];
const EDGE_PX = 70; // 画面の端からこの範囲へドラッグしている間は、自動で送る
const SCROLL_PX = 10;

let tabs = null;
let panel = null;
let editButton = null; // 「更新」と同じ行にある。空のときは常に一覧を出すため隠す
let onRender = null;
let body = null;
let layout = []; // [{ id, wide }] を並び順に持つ
let editing = false;
let drag = null;

function sanitize(saved) {
  if (!Array.isArray(saved)) return [];
  // 無くなった部品や重複は捨てる
  const seen = new Set();
  return saved
    .filter((t) => CATALOG.has(t?.id) && !seen.has(t.id) && seen.add(t.id))
    .map(({ id, wide }) => ({ id, wide: !!wide }));
}

function load() {
  try {
    return sanitize(getLayout().dashboard);
  } catch {
    return []; // 読めない環境では空の状態から始める
  }
}

// 他の端末で変えた配置を差し替える。編集中・ドラッグ中は呼び出し側で見送る
export function applyCustomLayout(saved) {
  const next = sanitize(saved);
  if (JSON.stringify(next) === JSON.stringify(layout)) return;
  layout = next;
  if (!layout.length) editing = false;
  if (panel) render();
}

function save() {
  patchLayout({ dashboard: layout });
}

const shortDate = (iso) => iso.slice(5).replace("-", "/");

function tileHtml({ id, wide }, i) {
  const { period, label, part, name } = CATALOG.get(id);
  const daily = period === DAILY;
  const range = daily ? "" : ` ${shortDate(body[period].from)}〜${shortDate(body[period].to)}`;
  const button = (action, text, title, disabled = false) =>
    `<button type="button" data-cd-${action}="${id}" aria-label="${label} ${name}を${title}"${disabled ? " disabled" : ""}>${text}</button>`;
  const tools = editing
    ? button("width", wide ? "半幅にする" : "全幅にする", wide ? "半幅にする" : "全幅にする") +
      button("up", "↑", "前へ移動", i === 0) +
      button("down", "↓", "後ろへ移動", i === layout.length - 1) +
      button("remove", "外す", "外す")
    : "";
  const chart = daily ? realtimePart(part) : buildPart(body, period, part);
  return (
    `<section class="cd-tile${wide ? " cd-wide" : ""}" data-cd-id="${id}" data-period="${period}" aria-label="${label} ${name}">` +
    `<div class="cd-head">${editing ? `<i class="cd-grip" aria-hidden="true">⠿</i>` : ""}<span>${label}${range}</span>${tools}</div>` +
    `${chart || `<div class="chart seg"><div class="pie-title">${name}</div><p class="rt-note">この期間の利用はありません。</p></div>`}</section>`
  );
}

const catalogHtml = () =>
  `<div class="cd-parts"><p>並べるグラフを選んでください。⠿ をドラッグすると並べ替えられます。</p>${GROUPS.map(
    ([period, label, parts]) =>
      `<div role="group" aria-label="${label}のグラフ"><b>${label}</b>${parts
        .map(([part, name]) => {
          const id = `${period}:${part}`;
          const on = layout.some((t) => t.id === id);
          return `<button type="button" data-cd-toggle="${id}" class="${on ? "active" : ""}" aria-pressed="${on}">${name}</button>`;
        })
        .join("")}</div>`,
  ).join("")}</div>`;

const ACTIONS = ["toggle", "width", "up", "down", "remove"];

// 描き直しても操作を続けられるよう、押していたボタンを探す条件を返す
function focusedButton() {
  const el = document.activeElement;
  if (!panel.contains(el)) return null;
  const action = ACTIONS.find((a) => el.hasAttribute(`data-cd-${a}`));
  return action ? `[data-cd-${action}="${el.getAttribute(`data-cd-${action}`)}"]` : null;
}

// パネルの外にある操作部品を、いまの配置に合わせる
function syncControls() {
  editButton.hidden = !layout.length;
  editButton.textContent = editing ? "完了" : "編集";
  // 日次のグラフがあるときだけ、期間と更新間隔の列を出す
  tabs.classList.toggle("cd-has-daily", customHasDaily());
}

function render() {
  syncControls();
  if (!body) return;
  const focus = focusedButton();
  const choosing = editing || !layout.length;
  panel.classList.toggle("cd-editing", editing);
  panel.innerHTML =
    (choosing ? catalogHtml() : "") +
    `<div class="cd-grid">${layout.map(tileHtml).join("")}</div>`;
  // 週次・月次タブ用の並べ替えの取っ手は、ここでは使わない
  panel.querySelectorAll(".drag-handle").forEach((el) => el.remove());
  panel.querySelectorAll("[data-key]").forEach((el) => el.removeAttribute("data-key"));
  onRender();
  if (focus) panel.querySelector(focus)?.focus({ preventScroll: true });
}

function change(action, id) {
  const i = layout.findIndex((t) => t.id === id);
  if (action === "remove" || (action === "toggle" && i >= 0)) {
    layout.splice(i, 1);
  } else if (action === "toggle") {
    layout.push({ id, wide: CATALOG.get(id).wide });
    editing = true;
  } else if (action === "width") {
    layout[i].wide = !layout[i].wide;
  } else {
    const [tile] = layout.splice(i, 1);
    layout.splice(i + (action === "up" ? -1 : 1), 0, tile);
  }
  if (!layout.length) editing = false; // 空のときは編集の状態によらず一覧を出す
  save();
  render();
}

// ドラッグ中は要素を動かさず、表示順（CSS の order）だけを変える。触れている
// 要素を付け替えると、スマホで操作が途切れることがあるため
function place() {
  const target = document.elementFromPoint(drag.x, drag.y)?.closest(".cd-tile");
  if (!target || target === drag.tile) return;
  const r = target.getBoundingClientRect();
  // 2列のときの半幅は左右、それ以外は上下のどちら側にいるかで決める
  const half = r.width < panel.clientWidth * 0.75;
  const after = half ? drag.x > r.left + r.width / 2 : drag.y > r.top + r.height / 2;
  const id = drag.tile.dataset.cdId;
  const order = drag.order.filter((x) => x !== id);
  order.splice(order.indexOf(target.dataset.cdId) + (after ? 1 : 0), 0, id);
  drag.order = order;
  panel.querySelectorAll(".cd-tile").forEach((el) => {
    el.style.order = order.indexOf(el.dataset.cdId);
  });
}

function autoScroll() {
  if (!drag) return;
  const dy = drag.y < EDGE_PX ? -SCROLL_PX : drag.y > window.innerHeight - EDGE_PX ? SCROLL_PX : 0;
  if (dy) {
    window.scrollBy(0, dy);
    place();
  }
  requestAnimationFrame(autoScroll);
}

function mountDrag() {
  panel.addEventListener("pointerdown", (e) => {
    const grip = e.target.closest(".cd-grip");
    if (!grip || !e.isPrimary || e.button !== 0) return;
    e.preventDefault();
    const tile = grip.closest(".cd-tile");
    tile.classList.add("cd-drag");
    drag = { pointer: e.pointerId, tile, x: e.clientX, y: e.clientY, order: layout.map((t) => t.id) };
    requestAnimationFrame(autoScroll);
  });
  window.addEventListener("pointermove", (e) => {
    if (e.pointerId !== drag?.pointer) return;
    drag.x = e.clientX;
    drag.y = e.clientY;
    place();
  });
  for (const type of ["pointerup", "pointercancel"]) {
    window.addEventListener(type, (e) => {
      if (e.pointerId !== drag?.pointer) return;
      const { order } = drag;
      drag = null;
      if (type === "pointerup") {
        layout.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
        save();
      }
      render(); // 途中で打ち切られたときは元の並びに戻る
    });
  }
}

// edit は「編集」ボタン、rendered はグラフを置き直した直後に呼ぶ処理
export function mountCustom(root, edit, rendered) {
  tabs = root;
  editButton = edit;
  onRender = rendered;
  layout = load();
  panel = document.createElement("div");
  panel.className = "panel panel-custom";
  tabs.append(panel);
  syncControls();
  editButton.addEventListener("click", () => {
    editing = !editing;
    render();
  });
  panel.addEventListener("click", (e) => {
    const button = e.target.closest("button");
    const action = button && ACTIONS.find((a) => button.hasAttribute(`data-cd-${a}`));
    if (action) change(action, button.getAttribute(`data-cd-${action}`));
  });
  mountDrag();
}

export function showCustom(newBody) {
  body = newBody;
  render();
}

// 並べ替えの途中は、グラフの差し替えを待つ
export const customBusy = () => drag !== null;

// 編集中・ドラッグ中は、他の端末の配置を適用しない
export const customEditing = () => editing || drag !== null;

// 日次の部品を置いている間は、日次タブと同じ間隔で更新する
export const customHasDaily = () => layout.some((t) => CATALOG.get(t.id).period === DAILY);
