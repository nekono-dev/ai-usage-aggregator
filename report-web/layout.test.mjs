import assert from "node:assert/strict";
import test from "node:test";
import { CUSTOM_CATALOG_IDS } from "./custom.mjs";
import {
  getLayout,
  initLayout,
  layoutRevision,
  layoutSaveFailed,
  patchLayout,
  resetLayoutForTest,
  retryLayoutSave,
  subscribeLayout,
  syncLayout,
} from "./layout.mjs";

const jsonRes = (body) => ({ ok: true, status: 200, json: async () => body });
const tick = () => new Promise((r) => setTimeout(r, 0));

test("カタログの全IDがサーバ側の検証形式に合う", () => {
  // app/main.py の DashboardTileIn.id と同じ形式
  const pattern = /^(today|last_7d|last_30d):[a-z]+$/;
  assert.equal(CUSTOM_CATALOG_IDS.length, 12);
  for (const id of CUSTOM_CATALOG_IDS) assert.match(id, pattern, id);
});

test("サーバの値を読み込む。届かなければ初期値で保存失敗を示す", async () => {
  resetLayoutForTest();
  await initLayout({ fetch: async () => jsonRes({ revision: 3, layout: { refreshSec: 60 } }) });
  assert.deepEqual(getLayout(), { refreshSec: 60 });
  assert.equal(layoutRevision(), 3);
  assert.equal(layoutSaveFailed(), false);

  resetLayoutForTest();
  const events = [];
  subscribeLayout((e) => events.push(e));
  await initLayout({ fetch: async () => { throw new Error("offline"); } });
  assert.deepEqual(getLayout(), {});
  assert.equal(layoutSaveFailed(), true);
  assert.equal(events.at(-1).saveFailed, true);
});

test("変更のたびに即時送る", async () => {
  resetLayoutForTest();
  const bodies = [];
  const fetch = async (url, opts = {}) => {
    if (opts.method === "PUT") {
      bodies.push(JSON.parse(opts.body));
      return jsonRes({ revision: 2, layout: { refreshSec: 15 } });
    }
    return jsonRes({ revision: 1, layout: { refreshSec: 60 } });
  };
  await initLayout({ fetch });
  patchLayout({ refreshSec: 15 });
  // デバウンスを待たずに送信が始まっている
  assert.deepEqual(bodies, [{ patch: { refreshSec: 15 } }]);
  await tick();
  assert.deepEqual(getLayout(), { refreshSec: 15 });
});

test("送信中の連続変更は最新値だけを続けて送る", async () => {
  resetLayoutForTest();
  const bodies = [];
  let release;
  const fetch = async (url, opts = {}) => {
    if (opts.method === "PUT") {
      bodies.push(JSON.parse(opts.body));
      if (bodies.length === 1) await new Promise((r) => { release = r; });
      return jsonRes({ revision: bodies.length + 1, layout: {} });
    }
    return jsonRes({ revision: 1, layout: {} });
  };
  await initLayout({ fetch });
  patchLayout({ dashboard: [{ id: "last_7d:trend", wide: true }] });
  patchLayout({ dashboard: [{ id: "last_7d:trend", wide: false }] });
  patchLayout({ dashboard: [{ id: "last_30d:share", wide: false }], refreshSec: 15 });
  assert.equal(bodies.length, 1); // 送信中は重ねて送らない
  release();
  await tick();
  await tick();
  // 中間の値は送らず、最後の変更が届く
  assert.deepEqual(bodies[1], {
    patch: { dashboard: [{ id: "last_30d:share", wide: false }], refreshSec: 15 },
  });
});

test("送信失敗は示し、再送で届く", async () => {
  resetLayoutForTest();
  let fail = true;
  const bodies = [];
  const fetch = async (url, opts = {}) => {
    if (opts.method === "PUT") {
      bodies.push(JSON.parse(opts.body));
      if (fail) return { ok: false, status: 500, json: async () => ({}) };
      return jsonRes({ revision: 2, layout: { refreshSec: 15 } });
    }
    return jsonRes({ revision: 1, layout: {} });
  };
  await initLayout({ fetch });
  patchLayout({ refreshSec: 15 });
  await tick();
  assert.equal(layoutSaveFailed(), true);
  fail = false;
  retryLayoutSave();
  await tick();
  assert.equal(layoutSaveFailed(), false);
  assert.equal(bodies.length, 2);
  assert.deepEqual(bodies[1], { patch: { refreshSec: 15 } });
});

test("他の端末の変更を取り直して適用する", async () => {
  resetLayoutForTest();
  let server = { revision: 1, layout: { refreshSec: 60, realtimeHours: 6 } };
  const fetch = async () => jsonRes(server);
  await initLayout({ fetch });
  const events = [];
  subscribeLayout((e) => events.push(e));
  server = {
    revision: 2,
    layout: {
      refreshSec: 15,
      realtimeHours: 6,
      dashboard: [{ id: "last_7d:trend", wide: true }],
    },
  };
  const changed = await syncLayout();
  assert.deepEqual(changed.sort(), ["dashboard", "refreshSec"]);
  assert.equal(getLayout().refreshSec, 15);
  assert.deepEqual(getLayout().dashboard, [{ id: "last_7d:trend", wide: true }]);
  assert.equal(layoutRevision(), 2);
  assert.deepEqual(events.at(-1).changed.sort(), ["dashboard", "refreshSec"]);
  // revision が進んでいなければ何もしない
  assert.deepEqual(await syncLayout(), []);
});

test("編集中の項目と未送信の項目は適用で上書きしない", async () => {
  resetLayoutForTest();
  let server = { revision: 1, layout: { dashboard: [], refreshSec: 60 } };
  let releasePut;
  const fetch = async (url, opts = {}) => {
    if (opts.method === "PUT") {
      await new Promise((r) => { releasePut = r; });
      // 実サーバは保存後の全体像を返す。他端末の dashboard も含まれる
      return jsonRes({
        revision: 3,
        layout: { dashboard: [{ id: "today:bars", wide: true }], refreshSec: 15, realtimeHours: 3 },
      });
    }
    return jsonRes(server);
  };
  await initLayout({ fetch });
  // 自分の refreshSec は送信中、dashboard は編集中として守る
  patchLayout({ refreshSec: 15 });
  server = {
    revision: 2,
    layout: { dashboard: [{ id: "today:bars", wide: true }], refreshSec: 30, realtimeHours: 3 },
  };
  const changed = await syncLayout(new Set(["dashboard"]));
  assert.deepEqual(changed, ["realtimeHours"]); // 守った項目以外だけ適用
  assert.deepEqual(getLayout().dashboard, []);
  assert.equal(getLayout().refreshSec, 15);
  assert.equal(layoutRevision(), 1); // 見送った分は次回に回す
  releasePut();
  await tick();
  // 保存応答の全体像から、見送っていた dashboard が適用される
  assert.deepEqual(getLayout().dashboard, [{ id: "today:bars", wide: true }]);
  assert.equal(getLayout().refreshSec, 15); // 自分の送信が後勝ちで残る
});

test("見送った項目は次の同期で適用される", async () => {
  resetLayoutForTest();
  let server = { revision: 1, layout: { dashboard: [] } };
  await initLayout({ fetch: async () => jsonRes(server) });
  server = { revision: 2, layout: { dashboard: [{ id: "last_30d:daily", wide: false }] } };
  assert.deepEqual(await syncLayout(new Set(["dashboard"])), []);
  assert.deepEqual(getLayout().dashboard, []);
  assert.deepEqual(await syncLayout(), ["dashboard"]);
  assert.deepEqual(getLayout().dashboard, [{ id: "last_30d:daily", wide: false }]);
  assert.equal(layoutRevision(), 2);
});
