// レポートのレイアウト情報（カスタム配置、グラフの並び、表示設定）を
// サーバ側に保存する。端末をまたいで同じ表示になる。
//
// 旧版が localStorage に保存していた値は、サーバ側がまだ空のときだけ
// 初回に移行する。サーバ側に既にある場合はサーバ側を正とし、旧値は消す。
// 更新は項目単位で送るため、別端末で別の項目を変えても上書きし合わない。
// 同じ項目を同時に変えた場合は、後から届いた値が残る。

const LEGACY_KEYS = {
  dashboard: "usage-report-dashboard",
  chartOrder: "usage-report-chart-order",
  view: "usage-report-view",
  refreshSec: "usage-report-refresh-sec",
  realtimeHours: "usage-report-realtime-hours",
};

let state = {};
let revision = 0;
let pending = {};
let timer = null;
let sending = null;
let fetchImpl = (...args) => fetch(...args);
let storage = null;

const parseJson = (value) => {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
};

export function readLegacyLayout(store) {
  const legacy = {};
  if (!store) return legacy;
  for (const [field, key] of Object.entries(LEGACY_KEYS)) {
    let raw;
    try {
      raw = store.getItem(key);
    } catch {
      continue;
    }
    if (raw == null) continue;
    if (field === "refreshSec") {
      const sec = Number(raw);
      if (Number.isFinite(sec)) legacy[field] = Math.min(Math.max(Math.round(sec), 1), 3600);
    } else if (field === "realtimeHours") {
      legacy[field] = raw === "today" ? "today" : Number(raw);
      if (legacy[field] !== "today" && ![1, 3, 6, 12, 24].includes(legacy[field])) {
        delete legacy[field];
      }
    } else {
      const value = parseJson(raw);
      if (value !== undefined) legacy[field] = value;
    }
  }
  return legacy;
}

function clearLegacy() {
  if (!storage) return;
  for (const key of Object.values(LEGACY_KEYS)) {
    try {
      storage.removeItem(key);
    } catch {
      // 消せなくても、次回もサーバ側を正として読む
    }
  }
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

// サーバ側の値を読み、必要なら旧 localStorage 値を移行する。
// 通信できないときは旧値をこの画面の間だけ使い、消さずに残す。
export async function initLayout({ fetch: customFetch, storage: customStorage } = {}) {
  if (customFetch) fetchImpl = customFetch;
  storage = customStorage ?? (typeof localStorage === "undefined" ? null : localStorage);
  const legacy = readLegacyLayout(storage);
  try {
    const current = await request("GET");
    revision = current.revision ?? 0;
    if (current.layout) {
      state = current.layout;
      clearLegacy();
    } else if (Object.keys(legacy).length) {
      const migrated = await request("PUT", { patch: legacy, create_only: true });
      revision = migrated.revision ?? revision;
      state = migrated.layout ?? legacy;
      clearLegacy();
    } else {
      state = {};
    }
  } catch (err) {
    console.error("レイアウト情報をサーバから取得できませんでした:", err);
    state = legacy;
  }
  return state;
}

export const getLayout = () => state;
export const layoutRevision = () => revision;

async function flush() {
  if (sending || !Object.keys(pending).length) return sending;
  const patch = pending;
  pending = {};
  sending = (async () => {
    try {
      const saved = await request("PUT", { patch });
      revision = saved.revision ?? revision;
      // 保存が通った時点で旧値は不要（移行に失敗していた場合の後始末）
      clearLegacy();
    } catch (err) {
      console.error("レイアウト情報をサーバへ保存できませんでした:", err);
      // 次の変更か再接続で送り直す。新しい変更があればそちらを優先する
      pending = { ...patch, ...pending };
    } finally {
      sending = null;
      if (Object.keys(pending).length && !timer) {
        timer = setTimeout(() => {
          timer = null;
          flush();
        }, 5000);
      }
    }
  })();
  return sending;
}

// 項目単位で更新する。短い間隔の連続操作はまとめて1回で送る。
export function patchLayout(patch) {
  state = { ...state, ...patch };
  pending = { ...pending, ...patch };
  clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    flush();
  }, 250);
}

export function retryLayoutSave() {
  if (Object.keys(pending).length) flush();
}

// テスト用。画面の実働では使わない
export function resetLayoutForTest() {
  state = {};
  revision = 0;
  pending = {};
  clearTimeout(timer);
  timer = null;
  sending = null;
}
