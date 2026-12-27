// ライブ取得モード: aggregator API から Python 版 fetch_all と同じ形の
// body / daily を組み立てる。取得は最大3リクエスト:
//   (a) group_by=day_model で月次末日（昨日）から遡る60日分
//   (b) 日次表の対象日が (a) の範囲外のときだけ group_by=model で追加取得
//   (c) データ時点（ログの最終収集時刻）を /v1/admin/status から取得
// 日付ルールは render.mjs の reportDates を使う。
import { reportDates, groupOf, addDaysISO } from "./render.mjs";

let requestCount = 0;
export function getRequestCount() {
  return requestCount;
}

async function fetchReport(baseUrl, apiKey, frm, to, groupBy) {
  const url = `${baseUrl}/v1/report?group_by=${groupBy}&from=${frm}&to=${to}`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  requestCount += 1;
  if (!res.ok) {
    throw new Error(`aggregator API ${res.status}: ${url}`);
  }
  return res.json();
}

// ログの最終収集時刻（ISO8601）。取れなくてもレポート本体は出せるよう、
// 失敗時は null を返す。
async function fetchCollectedAt(baseUrl, apiKey) {
  try {
    const res = await fetch(`${baseUrl}/v1/admin/status`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    requestCount += 1;
    if (!res.ok) throw new Error(`aggregator API ${res.status}`);
    return (await res.json()).collector?.last_collect?.at ?? null;
  } catch (err) {
    console.error("最終収集時刻の取得に失敗:", err.message);
    return null;
  }
}

// [from, to] の日付 ISO を昇順に列挙する
function dateRange(from, to) {
  const out = [];
  for (let d = from; ; d = addDaysISO(d, 1)) {
    out.push(d);
    if (d === to) break;
  }
  return out;
}

// 日次タブ用に、直近 hours 時間を1分ごと・モデル別で取る。
// 取れなくても週次・月次は出せるよう、失敗時は null を返す。
export async function fetchTimeline(baseUrl, apiKey, hours = 25) {
  const base = baseUrl.replace(/\/+$/, "");
  try {
    const res = await fetch(`${base}/v1/timeline?hours=${hours}&bucket_minutes=1`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    requestCount += 1;
    if (!res.ok) throw new Error(`aggregator API ${res.status}`);
    const { now, from, rows } = await res.json();
    return { now, from, rows };
  } catch (err) {
    console.error("直近の利用の取得に失敗:", err.message);
    return null;
  }
}

// 短い間隔の更新用。ログを収集させてから、直近1時間分だけを取る。
// 収集に失敗しても、すでに集計済みの分は返す（collectedAt は null）。
export async function fetchRecent(baseUrl, apiKey) {
  const base = baseUrl.replace(/\/+$/, "");
  let collectedAt = null;
  try {
    // 複数の画面から呼ばれても、収集は 0.5 秒に1回までに抑える
    const res = await fetch(`${base}/v1/admin/collect?max_age_sec=0.5`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    requestCount += 1;
    if (!res.ok) throw new Error(`aggregator API ${res.status}`);
    collectedAt = (await res.json()).at ?? null;
  } catch (err) {
    console.error("ログ収集の依頼に失敗:", err.message);
  }
  const timeline = await fetchTimeline(base, apiKey, 1);
  if (!timeline) throw new Error("直近の利用を取得できません");
  return { collectedAt, timeline };
}

export async function fetchLive(baseUrl, apiKey, now = new Date()) {
  const base = baseUrl.replace(/\/+$/, "");
  const dates = reportDates(now);
  const dailyDate = dates.daily;
  const [wf, wt] = dates.week;
  const [mf, mt] = dates.month;
  // build_html のタイトル日付は JST の当日（Python 版 build_html の
  // today.strftime と同じ）。reportDates の daily は 12:00 前は前日に
  // なるため、当日は別に求める。
  const jstNow = new Date(now.getTime() + 9 * 3600 * 1000);
  const titleDate =
    jstNow.getUTCHours() >= 12 ? dailyDate : addDaysISO(dailyDate, 1);

  // (a) 60日分の day_model
  const rangeFrom = addDaysISO(mt, -59);
  // 表示する時点より古いデータを出さないよう、時刻を先に確定してから集計を取る
  const collectedAt = await fetchCollectedAt(base, apiKey);
  const dm = await fetchReport(base, apiKey, rangeFrom, mt, "day_model");

  // by_day_models: 60日すべての日付をキーに持つ（実測の無い日は {}）
  const byDayModels = {};
  for (const d of dateRange(rangeFrom, mt)) byDayModels[d] = {};
  for (const g of dm.groups ?? []) {
    if (!(g.group in byDayModels)) byDayModels[g.group] = {};
    byDayModels[g.group][g.model] = {
      total_tokens: g.total_tokens,
      api_equivalent_cost_usd: g.api_equivalent_cost_usd,
    };
  }

  // ウィンドウ（週次・月次）の組み立て。by_model の並びは API の
  // group_by=model 応答（モデル名昇順）に合わせる。
  function buildWindow(from, to) {
    const days = dateRange(from, to);
    const modelAgg = new Map();
    const byDay = days.map((date) => {
      const models = byDayModels[date] ?? {};
      let totalTokens = 0;
      let totalCost = 0.0;
      const vendors = {};
      for (const [model, v] of Object.entries(models)) {
        totalTokens += v.total_tokens;
        totalCost += v.api_equivalent_cost_usd;
        const grp = groupOf(model);
        const agg = (vendors[grp] ??= {
          total_tokens: 0,
          api_equivalent_cost_usd: 0.0,
        });
        agg.total_tokens += v.total_tokens;
        agg.api_equivalent_cost_usd += v.api_equivalent_cost_usd;
      }
      return {
        date,
        total_tokens: totalTokens,
        api_equivalent_cost_usd: totalCost,
        vendors,
      };
    });
    for (const date of days) {
      for (const g of dm.groups ?? []) {
        if (g.group !== date) continue;
        let agg = modelAgg.get(g.model);
        if (!agg) {
          agg = {
            model: g.model,
            total_tokens: 0,
            api_equivalent_cost_usd: 0.0,
            records: 0,
            input_tokens: 0,
            output_tokens: 0,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
          };
          modelAgg.set(g.model, agg);
        }
        agg.total_tokens += g.total_tokens;
        agg.api_equivalent_cost_usd += g.api_equivalent_cost_usd;
        agg.records += g.records;
        agg.input_tokens += g.input_tokens ?? 0;
        agg.output_tokens += g.output_tokens ?? 0;
        agg.cache_read_tokens += g.cache_read_tokens ?? 0;
        agg.cache_write_tokens += g.cache_write_tokens ?? 0;
      }
    }
    const byModel = [...modelAgg.values()].sort((a, b) =>
      a.model < b.model ? -1 : a.model > b.model ? 1 : 0,
    );
    return { from, to, by_model: byModel, by_day: byDay };
  }

  const body = {
    last_7d: buildWindow(wf, wt),
    last_30d: buildWindow(mf, mt),
    by_day_models: byDayModels,
  };

  // daily report（group_by=model の応答と同じ形）
  let daily;
  if (dailyDate >= rangeFrom && dailyDate <= mt) {
    const groups = (dm.groups ?? [])
      .filter((g) => g.group === dailyDate)
      .map((g) => ({
        group: g.model,
        total_tokens: g.total_tokens,
        api_equivalent_cost_usd: g.api_equivalent_cost_usd,
        records: g.records,
      }));
    daily = { from: dailyDate, to: dailyDate, group_by: "model", groups };
  } else {
    // (b) 対象日が60日範囲の外（JST 12:00 以降で対象日 = 当日など）
    daily = await fetchReport(base, apiKey, dailyDate, dailyDate, "model");
  }

  return { body, daily, dailyDate, titleDate, collectedAt };
}

// レポート画面のレイアウト情報。aggregator の SQLite に保存し、
// 端末をまたいで共有する。API キーはここ（サーバ側）だけが持つ。
export async function fetchLayout(baseUrl, apiKey) {
  const base = baseUrl.replace(/\/+$/, "");
  const res = await fetch(`${base}/v1/report-layout`, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  requestCount += 1;
  if (!res.ok) throw new Error(`aggregator API ${res.status}`);
  return res.json();
}

export async function saveLayout(baseUrl, apiKey, body) {
  const base = baseUrl.replace(/\/+$/, "");
  const res = await fetch(`${base}/v1/report-layout`, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  requestCount += 1;
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}
