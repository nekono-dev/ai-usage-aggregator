// 画面の更新役。/api/report からデータを取り、グラフ部分だけを差し替える。
// 通信できないときは、この端末に保存した前回のデータを表示する。
// 日次の更新間隔は画面で指定でき（1秒〜）、サーバ側に記憶する。
// 1分より短いときは、直近分だけを /api/realtime から取り直す。
// 週次・月次は前日までの集計なので、指定によらず1分ごとに取り直す。
import { asOfLine, buildPanels } from "/render.mjs";
import { applyCustomLayout, customBusy, customEditing, customHasDaily, mountCustom, showCustom } from "/custom.mjs";
import { applyRealtimeHours, drawRealtime, mergeTimeline, mountRealtime, showRealtime } from "/realtime.mjs";
import { applyTrend, mountTrend, trendPressed } from "/trend.mjs";
import { getLayout, initLayout, layoutSaveFailed, patchLayout, retryLayoutSave, subscribeLayout, syncLayout } from "/layout.mjs";

const message = document.getElementById("message");
let layoutReady = false; // 部品を置き終えるまでは、保存失敗の表示だけ受ける

// 保存できないときは、更新ボタンの隣に最小限だけ示す
function showLayoutSaveState() {
  if (layoutSaveFailed()) {
    message.textContent = "配置を保存できませんでした。";
  } else if (message.textContent === "配置を保存できませんでした。") {
    message.textContent = "";
  }
}

// 他の端末の変更を、変わった項目だけ画面へ反映する
function applyRemoteLayout(changed) {
  const layout = getLayout();
  for (const field of changed) {
    if (field === "dashboard") applyCustomLayout(layout.dashboard);
    else if (field === "chartOrder") window.applyReportState();
    else if (field === "view") restoreView();
    else if (field === "realtimeHours") applyRealtimeHours(layout.realtimeHours);
    else if (field === "refreshSec") {
      intervalSec = parseInterval(String(layout.refreshSec ?? "")) ?? intervalSec;
      intervalInput.value = intervalSec;
    }
  }
}

subscribeLayout(({ changed, source }) => {
  // patchLayout で state が差し替わっても、操作スクリプトの参照を最新に保つ
  window.reportLayout = getLayout();
  showLayoutSaveState();
  if (layoutReady && source === "remote") applyRemoteLayout(changed);
});

// レイアウト情報（カスタム配置、並び、表示設定）はサーバ側から読む。
// 部品を置く前に読み終える。届かないときは初期値で表示する
await initLayout();
window.reportLayout = getLayout();
window.saveReportLayout = patchLayout;

const API = "/api/report";
const DATA_CACHE = "report-data";
const RECENT_API = "/api/realtime";
const FULL_SEC = 60; // 全体を取り直す最短の間隔。app の定期収集（既定1分）に合わせる
const RETRY_SEC = 5; // 失敗したあと、取り直すまでの間隔
const MIN_SEC = 1;
const MAX_SEC = 3600;

const tabs = document.querySelector(".tabs");
const asOf = document.getElementById("as-of");
const button = document.getElementById("refresh");
mountRealtime(tabs);
mountTrend(tabs);
// 配置を変えるたびに、置き直したグラフへ中身と選択状態を反映する
mountCustom(tabs, document.getElementById("dashboard-edit"), () => {
  drawRealtime();
  window.applyReportState();
  applyTrend(shownReport.body);
});
const intervalInput = document.getElementById("interval");
const realtimeTab = document.getElementById("tab-realtime");
const customTab = document.getElementById("tab-custom");

let shownBody = null; // 表示中のデータ（変化が無ければ描き直さない）
let shownReport = null;
let intervalSec = FULL_SEC;
let lastFull = 0; // 全体の取得を最後に始めた時刻
let lastAny = 0; // 直近分だけの取得も含め、最後に始めた時刻
let failed = false;
let loading = false;
let requested = false; // 取得中に「更新」が押された

class LoginRequired extends Error {}

function show(report) {
  shownReport = report;
  asOf.innerHTML = asOfLine(report.collectedAt, report.body.last_30d.to, true);
  document.title = `AI利用量 ${report.titleDate}`;
  // 週次・月次を先に置く。推移のモデルのボタンが無いうちに
  // applyReportState が動くと、復元した選択がトータルへ戻るため
  const body = JSON.stringify(report.body);
  // グラフをなぞったり並べ替えたりしている間は差し替えず、次の更新に回す
  if (body !== shownBody && !trendPressed() && !customBusy()) {
    const html = buildPanels(report.body);
    tabs.querySelectorAll(".panel-weekly,.panel-monthly").forEach((p) => p.remove());
    tabs.insertAdjacentHTML("beforeend", html);
    showCustom(report.body);
    shownBody = body;
  }
  showRealtime(report);
}

// 前回見ていた表示に戻す。curMetric / trendSel / legendSel は render.mjs の
// 操作スクリプトが持つ選択状態
function restoreView() {
  const saved = getLayout().view;
  const tab = ["tab-custom", "tab-realtime", "tab-weekly", "tab-monthly"].find((id) => id === saved?.tab);
  if (tab) document.getElementById(tab).checked = true;
  if (["tokens", "cost"].includes(saved?.metric)) window.curMetric = saved.metric;
  // 推移の選択は単一選択。複数選択だった頃の保存値（配列）は先頭だけ受ける
  const trend = Array.isArray(saved?.trend) ? saved.trend[0] : saved?.trend;
  if (typeof trend === "string" && trend) window.trendSel = trend;
  // 凡例の複数選択は日次グラフだけ。それ以外の範囲の保存値は捨てる
  if (Array.isArray(saved?.legend?.realtime)) {
    window.legendSel.realtime = saved.legend.realtime.filter((k) => typeof k === "string");
  }
  window.showMetric();
}

function saveView() {
  const tab = document.querySelector('input[name="period"]:checked').id;
  const legend = { realtime: [...(window.legendSel.realtime ?? [])] };
  patchLayout({
    view: { tab, metric: window.curMetric, trend: [window.trendSel], legend },
  });
}

async function request(url) {
  // ログイン切れのとき Cloudflare Access は別サイトへ転送する。
  // 追いかけずに検出し、再ログインを案内する
  const res = await fetch(url, { redirect: "manual", cache: "no-store" });
  if (res.type === "opaqueredirect" || res.status === 401 || res.status === 403) {
    throw new LoginRequired();
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res;
}

async function fetchReport() {
  const res = await request(API);
  const copy = res.clone();
  const report = await res.json();
  try {
    await (await caches.open(DATA_CACHE)).put(API, copy);
  } catch {
    // 保存できない環境（プライベートモード等）でも表示は続ける
  }
  return report;
}

// 直近分だけを取り直し、表示中のデータに重ねる
async function fetchRecent() {
  const { collectedAt, timeline } = await (await request(RECENT_API)).json();
  return {
    ...shownReport,
    collectedAt: collectedAt ?? shownReport.collectedAt,
    timeline: mergeTimeline(shownReport.timeline, timeline),
  };
}

async function savedReport() {
  try {
    const res = await (await caches.open(DATA_CACHE)).match(API);
    return res ? await res.json() : null;
  } catch {
    return null;
  }
}

// 編集中・ドラッグ中の項目は、他の端末の変更で上書きしない
function protectedFields() {
  const protect = new Set();
  if (customEditing()) protect.add("dashboard");
  if (document.querySelector(".drag-float")) protect.add("chartOrder");
  if (document.activeElement === intervalInput) protect.add("refreshSec");
  return protect;
}

async function refresh(recentOnly = false) {
  // ドラッグ中に差し替えると操作が途切れるため見送る
  if (loading || document.querySelector(".drag-float")) return;
  loading = true;
  lastAny = Date.now();
  if (!recentOnly) {
    lastFull = lastAny;
    button.disabled = true;
  }
  try {
    // 全体更新の周期で、他の端末のレイアウト変更も取り直す
    if (!recentOnly) syncLayout(protectedFields());
    show(await (recentOnly ? fetchRecent() : fetchReport()));
    failed = false;
    message.textContent = "";
    showLayoutSaveState();
  } catch (err) {
    failed = true;
    if (shownBody === null) {
      const saved = await savedReport();
      if (saved) show(saved);
      else asOf.innerHTML = "<p>表示できるデータがありません。</p>";
    }
    const suffix = shownBody === null ? "" : "前回のデータを表示しています。";
    if (err instanceof LoginRequired) {
      message.textContent = `ログインの期限が切れました。${suffix}`;
      const link = document.createElement("a");
      link.href = "/index.html";
      link.textContent = "ログインし直す";
      message.append(link);
    } else {
      console.error(err);
      message.textContent = `最新のデータを取得できませんでした。${suffix}`;
    }
  } finally {
    loading = false;
    button.disabled = false;
  }
  if (requested) {
    requested = false;
    refresh();
  }
}

function refreshIfStale() {
  if (document.hidden || loading) return;
  const now = Date.now();
  const showsDaily = realtimeTab.checked || (customTab.checked && customHasDaily());
  const sec = showsDaily ? intervalSec : FULL_SEC;
  const passed = (since, sec) => now - since >= sec * 1000;
  if (failed) {
    if (passed(lastAny, RETRY_SEC)) refresh();
  } else if (passed(lastFull, Math.max(FULL_SEC, sec))) {
    refresh();
  } else if (
    sec < FULL_SEC && shownReport?.timeline && passed(lastAny, sec)
  ) {
    refresh(true);
  }
}

// 範囲外は端の値に直す。数字でなければ null
function parseInterval(value) {
  const sec = Math.round(Number(value));
  return value && Number.isFinite(sec) ? Math.min(Math.max(sec, MIN_SEC), MAX_SEC) : null;
}

intervalSec = parseInterval(String(getLayout().refreshSec ?? "")) ?? FULL_SEC;
intervalInput.value = intervalSec;
intervalInput.addEventListener("change", () => {
  intervalSec = parseInterval(intervalInput.value) ?? intervalSec;
  intervalInput.value = intervalSec;
  patchLayout({ refreshSec: intervalSec });
});

restoreView();
document.addEventListener("change", (e) => {
  if (e.target.name === "period") saveView();
});
// 選択状態を変える操作スクリプトの方が先に登録されているため、変更後の値が入る
document.addEventListener("click", (e) => {
  if (e.target.closest("[data-metric],[data-legend-item],[data-legend-clear]")) saveView();
});

button.addEventListener("click", () => {
  if (loading) requested = true;
  else refresh();
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) return;
  syncLayout(protectedFields());
  refreshIfStale();
});
window.addEventListener("focus", () => syncLayout(protectedFields()));
window.addEventListener("online", () => { retryLayoutSave(); refresh(); });
setInterval(refreshIfStale, 100); // 期限が来ているかの確認（通信はしない）
layoutReady = true;
refresh();

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch((err) => {
    console.error("オフライン機能の登録に失敗:", err);
  });
}
