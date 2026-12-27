import assert from "node:assert/strict";
import test from "node:test";
import {
  getLayout,
  initLayout,
  patchLayout,
  readLegacyLayout,
  resetLayoutForTest,
} from "./layout.mjs";

const storageOf = (entries) => {
  const map = new Map(Object.entries(entries));
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    removeItem: (k) => map.delete(k),
  };
};
const jsonRes = (body) => ({ ok: true, status: 200, json: async () => body });

test("旧 localStorage 値を読み取る", () => {
  const legacy = readLegacyLayout(storageOf({
    "usage-report-dashboard": JSON.stringify([{ id: "weekly:trend", wide: true }]),
    "usage-report-chart-order": JSON.stringify(["trend", "models"]),
    "usage-report-view": JSON.stringify({ tab: "tab-custom", metric: "cost", trend: ["__all__"] }),
    "usage-report-refresh-sec": "15",
    "usage-report-realtime-hours": "today",
  }));
  assert.deepEqual(legacy, {
    dashboard: [{ id: "weekly:trend", wide: true }],
    chartOrder: ["trend", "models"],
    view: { tab: "tab-custom", metric: "cost", trend: ["__all__"] },
    refreshSec: 15,
    realtimeHours: "today",
  });
});

test("サーバが空なら旧値を移行して消す", async () => {
  resetLayoutForTest();
  const storage = storageOf({ "usage-report-refresh-sec": "15" });
  const calls = [];
  const fetch = async (url, opts = {}) => {
    calls.push([opts.method ?? "GET", opts.body ? JSON.parse(opts.body) : null]);
    return opts.method === "PUT"
      ? jsonRes({ revision: 1, layout: { refreshSec: 15 }, created: true })
      : jsonRes({ revision: 0, layout: null });
  };
  await initLayout({ fetch, storage });
  assert.deepEqual(getLayout(), { refreshSec: 15 });
  assert.deepEqual(calls[1], ["PUT", { patch: { refreshSec: 15 }, create_only: true }]);
  assert.equal(storage.map.size, 0);
});

test("サーバに値があればサーバを正とし旧値を消す", async () => {
  resetLayoutForTest();
  const storage = storageOf({ "usage-report-refresh-sec": "15" });
  const fetch = async () => jsonRes({ revision: 3, layout: { refreshSec: 60 } });
  await initLayout({ fetch, storage });
  assert.deepEqual(getLayout(), { refreshSec: 60 });
  assert.equal(storage.map.size, 0);
});

test("通信できないときは旧値を残して使う", async () => {
  resetLayoutForTest();
  const storage = storageOf({ "usage-report-refresh-sec": "15" });
  const fetch = async () => { throw new Error("offline"); };
  await initLayout({ fetch, storage });
  assert.deepEqual(getLayout(), { refreshSec: 15 });
  assert.equal(storage.map.size, 1);
});

test("項目単位の更新をまとめて送る", async () => {
  resetLayoutForTest();
  const bodies = [];
  const fetch = async (url, opts = {}) => {
    if (opts.method === "PUT") {
      bodies.push(JSON.parse(opts.body));
      return jsonRes({ revision: 2, layout: {} });
    }
    return jsonRes({ revision: 1, layout: { refreshSec: 60 } });
  };
  await initLayout({ fetch, storage: storageOf({}) });
  patchLayout({ refreshSec: 15 });
  patchLayout({ realtimeHours: 6 });
  await new Promise((r) => setTimeout(r, 400));
  assert.deepEqual(bodies, [{ patch: { refreshSec: 15, realtimeHours: 6 } }]);
  assert.deepEqual(getLayout(), { refreshSec: 15, realtimeHours: 6 });
});
