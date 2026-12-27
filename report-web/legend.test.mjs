// 凡例の複数選択（案B）は日次グラフだけに効く。週次・月次のモデル別
// 推移、モデル別単価、利用割合は従来の表示（推移は単一選択のチップ）で、
// 強調の対象にしない。操作そのものは SORT_SCRIPT の applyLegend が担う。
import assert from "node:assert/strict";
import test from "node:test";
import { buildHtml, buildShell } from "./render.mjs";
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

test("週次・月次は凡例強調の対象にしない", () => {
  // 凡例ボタン・系列キー・解除ボタンを持たない（操作スクリプト内の
  // セレクタ文字列は除くため、属性の形で確かめる）
  assert.ok(!html.includes(' data-legend-root="'));
  assert.ok(!html.includes(' data-legend-item="'));
  assert.ok(!html.includes(' data-legend-series="'));
  assert.ok(!html.includes("data-legend-clear hidden"));
  assert.ok(!html.includes("トータルに戻す"));
  // 推移は単一選択のチップで、系列ごとに SVG を切り替える従来の形
  assert.ok(html.includes('data-tchip="__all__" class="active"'));
  assert.ok(html.includes('data-tsvg="__all__:tokens"'));
  assert.ok(html.includes('data-tsvg="claude-opus-5-6:cost" hidden'));
  assert.ok(!html.includes("data-cur="));
  assert.ok(!html.includes("function layoutTrend"));
  // 単価のカテゴリ凡例と利用割合の凡例は静的な表示
  assert.ok(html.includes('<div class="cat-legend"><span><i style="background:#9aa5b1"></i>キャッシュ読</span>'));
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
  // モデル一覧はモデル別推移のチップと同じく1行に収め、横スクロールで出す
  assert.ok(buildShell().includes(".rt-legend{display:flex;gap:6px;flex-wrap:nowrap;overflow-x:auto;"));
  assert.ok(buildShell().includes(".rt-legend .legend-item,.rt-legend .legend-clear{flex:0 0 auto;white-space:nowrap}"));
  // 選択の反映と複数選択のトグルが操作スクリプトにある
  assert.ok(html.includes("function applyLegend()"));
  assert.ok(html.includes("sel.splice(i, 1)"));
});
