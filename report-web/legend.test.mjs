// 凡例の複数選択（案B）の描画側の固定。操作そのものは SORT_SCRIPT の
// applyLegend が担い、ここではボタン・対象系列・解除・既定の形を確かめる。
import assert from "node:assert/strict";
import test from "node:test";
import { buildHtml } from "./render.mjs";
import { buildRealtime } from "./realtime.mjs";

const models = [
  ["claude-opus-5-6", 50_000_000, 60],
  ["claude-sonnet-5-6", 20_000_000, 10],
  ["gpt-6.2-sol", 5_000_000, 4],
];
const windowOf = (from, to, days) => ({
  from,
  to,
  by_model: models.map(([model, total_tokens, api_equivalent_cost_usd]) => ({
    model,
    total_tokens,
    api_equivalent_cost_usd,
    cache_read_tokens: total_tokens / 2,
    cache_write_tokens: total_tokens / 10,
    input_tokens: total_tokens / 5,
    output_tokens: total_tokens / 20,
  })),
  by_day: Array.from({ length: days }, (_, i) => ({
    date: `2026-12-${String(20 + i).padStart(2, "0")}`,
    total_tokens: 1_000_000,
    api_equivalent_cost_usd: 1,
    vendors: { Claude: { total_tokens: 800_000, api_equivalent_cost_usd: 0.8 } },
  })),
});
const by_day_models = {};
for (let i = 0; i < 60; i++) {
  const d = new Date(Date.UTC(2026, 9, 29 + i)).toISOString().slice(0, 10);
  by_day_models[d] = Object.fromEntries(
    models.map(([m, t, c]) => [m, { total_tokens: t / 30 + i, api_equivalent_cost_usd: c / 30 }]),
  );
}
const body = {
  last_7d: windowOf("2026-12-20", "2026-12-26", 7),
  last_30d: windowOf("2026-11-27", "2026-12-26", 30),
  by_day_models,
};
const html = buildHtml(body, "2026-12-27");

test("凡例は複数選択のボタンで、解除ボタンを持つ", () => {
  for (const scope of ["trend", "unitprice-last_7d", "share-last_7d", "share-last_30d"]) {
    assert.ok(html.includes(`data-legend-root="${scope}"`), scope);
  }
  assert.ok(html.includes('data-legend-item="claude-opus-5-6"'));
  assert.ok(html.includes('data-legend-item="output"'));
  assert.ok(html.includes("すべて表示"));
  assert.ok(html.includes("トータルに戻す"));
  // 選択の反映と複数選択のトグルが操作スクリプトにある
  assert.ok(html.includes("function applyLegend()"));
  assert.ok(html.includes("sel.splice(i, 1)"));
});

test("推移は既定がトータルのみで、全系列を重ねて描く", () => {
  assert.ok(html.includes('data-legend-default="__all__"'));
  assert.ok(html.includes('data-legend-series="__all__" class="legend-on"'));
  assert.ok(html.includes('data-tsvg="tokens"'));
  assert.ok(html.includes('data-tsvg="cost" hidden'));
  assert.ok(!html.includes('data-tsvg="__all__:tokens"'));
  // 縦軸を引き直すための系列値を持つ
  assert.ok(html.includes("data-cur="));
  assert.ok(html.includes("function layoutTrend(root, sel)"));
});

test("日次は凡例ボタンと棒・内訳の系列キーを持つ", () => {
  const now = Math.floor(Date.UTC(2026, 11, 27, 8, 30) / 1000);
  const rows = models.map(([model, t, c]) => ({
    start: now - 600,
    model,
    total_tokens: t / 50,
    api_equivalent_cost_usd: c / 50,
  }));
  const rt = buildRealtime(
    { timeline: { now, rows }, body },
    { hours: 6, selected: now - 600, width: 880 },
  );
  assert.ok(rt.includes('data-legend-root="realtime"'));
  assert.equal((rt.match(/data-legend-item=/g) || []).length, 3);
  assert.ok(rt.includes('<rect data-legend-series="claude-opus-5-6"'));
  assert.ok(rt.includes('<div class="row" data-legend-series="claude-opus-5-6">'));
  assert.ok(rt.includes("すべて表示"));
});
