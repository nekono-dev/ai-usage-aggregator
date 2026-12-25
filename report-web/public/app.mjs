// 画面の更新役。/api/report からデータを取り、グラフ部分だけを差し替える。
// 通信できないときは、この端末に保存した前回のデータを表示する。
import { asOfLine, buildPanels } from "/render.mjs";
import { showRealtime } from "/realtime.mjs";

const API = "/api/report";
const DATA_CACHE = "report-data";
const REFRESH_MS = 60 * 1000; // app のログ収集間隔（既定1分）に合わせる

const tabs = document.querySelector(".tabs");
const asOf = document.getElementById("as-of");
const message = document.getElementById("message");
const button = document.getElementById("refresh");

let shownBody = null; // 表示中のデータ（変化が無ければ描き直さない）
let lastSuccess = 0;
let loading = false;

class LoginRequired extends Error {}

function show(report) {
  asOf.innerHTML = asOfLine(report.collectedAt, report.body.last_30d.to);
  document.title = `AI利用量 ${report.titleDate}`;
  showRealtime(tabs, report);
  const body = JSON.stringify(report.body);
  if (body === shownBody) return;
  const html = buildPanels(report.body);
  tabs.querySelectorAll(".panel:not(.panel-realtime)").forEach((p) => p.remove());
  tabs.insertAdjacentHTML("beforeend", html);
  window.applyReportState();
  shownBody = body;
}

async function fetchReport() {
  // ログイン切れのとき Cloudflare Access は別サイトへ転送する。
  // 追いかけずに検出し、再ログインを案内する
  const res = await fetch(API, { redirect: "manual", cache: "no-store" });
  if (res.type === "opaqueredirect" || res.status === 401 || res.status === 403) {
    throw new LoginRequired();
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const copy = res.clone();
  const report = await res.json();
  try {
    await (await caches.open(DATA_CACHE)).put(API, copy);
  } catch {
    // 保存できない環境（プライベートモード等）でも表示は続ける
  }
  return report;
}

async function savedReport() {
  try {
    const res = await (await caches.open(DATA_CACHE)).match(API);
    return res ? await res.json() : null;
  } catch {
    return null;
  }
}

async function refresh() {
  // ドラッグ中に差し替えると操作が途切れるため見送る
  if (loading || document.querySelector(".drag-float")) return;
  loading = true;
  button.disabled = true;
  try {
    show(await fetchReport());
    lastSuccess = Date.now();
    message.textContent = "";
  } catch (err) {
    lastSuccess = 0; // 次の定期確認で取り直す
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
}

function refreshIfStale() {
  if (!document.hidden && Date.now() - lastSuccess >= REFRESH_MS) refresh();
}

button.addEventListener("click", refresh);
document.addEventListener("visibilitychange", refreshIfStale);
window.addEventListener("online", refresh);
setInterval(refreshIfStale, 5 * 1000); // 期限が来ているかの確認（通信はしない）
refresh();

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch((err) => {
    console.error("オフライン機能の登録に失敗:", err);
  });
}
