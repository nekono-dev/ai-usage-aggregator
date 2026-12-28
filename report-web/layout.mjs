// レポートのレイアウト情報（カスタム配置、グラフの並び、表示設定）を
// サーバ側に保存する。端末をまたいで同じ表示になる。
//
// 保存は変更のたびに即時送る。送信中に重なった変更は最新値だけを保持し、
// 送信が終わり次第送るため、最後の変更が必ずサーバへ届く。
// 他の端末の変更は、全体更新と画面復帰のときに取り直して適用する。
// 自分が編集中・ドラッグ中の項目と、自分の未送信・送信中の項目は
// 適用で上書きしない。更新は項目単位のため、別々の項目は上書きし合わない。
// 同じ項目を同時に変えた場合は、後から届いた値が残る。

let state = {};
let revision = 0;
let pending = {}; // まだ送っていない最新値（項目単位）
let sendingPatch = null; // 送信中の項目
let sending = null;
let retryTimer = null;
let saveFailed = false;
let fetchImpl = (...args) => fetch(...args);
const listeners = new Set();

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function notify(changed, source) {
  const event = { changed, source, saveFailed };
  for (const listener of listeners) listener(event);
}

// 変更と保存失敗の通知を受ける。戻り値で解除する
export function subscribeLayout(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

async function request(method, body) {
  const res = await fetchImpl("/api/layout", {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    cache: "no-store",
    redirect: "manual",
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

// サーバ側の値を読み込む。通信できないときは初期値で表示し、
// 保存できない旨を通知する。次の同期で取り直せる
export async function initLayout({ fetch: customFetch } = {}) {
  if (customFetch) fetchImpl = customFetch;
  try {
    const current = await request("GET");
    revision = current.revision ?? 0;
    state = current.layout ?? {};
    saveFailed = false;
  } catch (err) {
    console.error("レイアウト情報をサーバから取得できませんでした:", err);
    state = {};
    revision = 0;
    saveFailed = true;
    notify([], "init");
  }
  return state;
}

export const getLayout = () => state;
export const layoutRevision = () => revision;
export const layoutSaveFailed = () => saveFailed;

// サーバ側の全体像を手元へ取り込む。守る項目（編集中・未送信・送信中）は
// 上書きせず、見送った項目があれば revision を進めないため、
// 次の同期で改めて取り込める。取り込んだ項目名を返す
function mergeRemote(remote, protect = new Set()) {
  if (!remote?.layout) {
    if ((remote?.revision ?? 0) > revision) revision = remote.revision;
    return [];
  }
  const changed = [];
  let skipped = false;
  for (const [field, value] of Object.entries(remote.layout)) {
    if (same(state[field], value)) continue;
    if (protect.has(field) || field in pending || (sendingPatch && field in sendingPatch)) {
      skipped = true;
      continue;
    }
    state = { ...state, [field]: value };
    changed.push(field);
  }
  if (!skipped && (remote.revision ?? 0) > revision) revision = remote.revision;
  if (changed.length) notify(changed, "remote");
  return changed;
}

// 他の端末の変更を取り直す。protect は編集中・ドラッグ中の項目名
export async function syncLayout(protect = new Set()) {
  try {
    const current = await request("GET");
    if ((current.revision ?? 0) <= revision && !saveFailed) return [];
    const changed = mergeRemote(current, protect);
    if (saveFailed && !Object.keys(pending).length) {
      saveFailed = false;
      notify(changed, "remote");
    }
    return changed;
  } catch (err) {
    console.error("レイアウト情報をサーバから取得できませんでした:", err);
    return [];
  }
}

async function flush() {
  if (sending || !Object.keys(pending).length) return sending;
  const patch = pending;
  pending = {};
  sendingPatch = patch;
  sending = (async () => {
    try {
      const saved = await request("PUT", { patch });
      const wasFailed = saveFailed;
      saveFailed = false;
      sendingPatch = null;
      // 応答の全体像に他の端末の変更が含まれていれば取り込む
      mergeRemote(saved);
      if (wasFailed) notify([], "save");
    } catch (err) {
      console.error("レイアウト情報をサーバへ保存できませんでした:", err);
      // 次の変更か再接続・定期再送で送り直す。新しい変更があればそちらを優先する
      pending = { ...patch, ...pending };
      sendingPatch = null;
      if (!saveFailed) {
        saveFailed = true;
        notify([], "save");
      }
      clearTimeout(retryTimer);
      retryTimer = setTimeout(() => {
        retryTimer = null;
        flush();
      }, 5000);
    } finally {
      sending = null;
      // 送信中に重なった変更は、待たずに続けて送る
      if (Object.keys(pending).length && !retryTimer) flush();
    }
  })();
  return sending;
}

// 項目単位で更新し、変更のたびに即時送る
export function patchLayout(patch) {
  state = { ...state, ...patch };
  pending = { ...pending, ...patch };
  notify(Object.keys(patch), "local");
  flush();
}

export function retryLayoutSave() {
  clearTimeout(retryTimer);
  retryTimer = null;
  if (Object.keys(pending).length) flush();
}

// テスト用。画面の実働では使わない
export function resetLayoutForTest() {
  state = {};
  revision = 0;
  pending = {};
  sendingPatch = null;
  sending = null;
  saveFailed = false;
  clearTimeout(retryTimer);
  retryTimer = null;
  listeners.clear();
}
