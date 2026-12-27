// AI使用量レポートの描画専用 Web アプリ（SPA / PWA）。
//
// 画面の枠と部品（public/、render.mjs）を配り、データは /api/report で
// 返す。/api/realtime は短い間隔の更新用で、直近1時間分だけを返す。
// データは持たず、リクエストのたびに aggregator API から取得する
// （最大4リクエスト、fetch.mjs）。API キーはブラウザへ渡さない。
// 描画仕様の正は report/usage_charts.py で、同じデータに対する
// buildHtml / buildTables の出力はバイト単位で一致させる。
//
// 環境変数:
//   AGGREGATOR_BASE_URL  aggregator API の URL（例: http://app:8000）
//   AGGREGATOR_API_KEY   aggregator の API キー（サーバ側だけに置く）
//   PORT                 待ち受けポート（既定 8080）
import { readFileSync } from "node:fs";
import http from "node:http";
import { buildShell, buildTables } from "./render.mjs";
import { fetchLayout, fetchLive, fetchRecent, fetchTimeline, saveLayout } from "./fetch.mjs";

const baseUrl = process.env.AGGREGATOR_BASE_URL;
const apiKey = process.env.AGGREGATOR_API_KEY;
const port = Number(process.env.PORT || 8080);

if (!baseUrl || !apiKey) {
  console.error(
    "AGGREGATOR_BASE_URL / AGGREGATOR_API_KEY が未設定です。終了します。",
  );
  process.exit(1);
}

const HTML = "text/html; charset=utf-8";
const JS = "text/javascript; charset=utf-8";
const read = (path) => readFileSync(new URL(path, import.meta.url));

// 配ってよいファイルだけを起動時に読み込む（パス指定で他のファイルは読めない）
const shell = Buffer.from(buildShell(process.env.APP_RELEASE));
const STATIC = new Map([
  ["/", [HTML, shell]],
  ["/index.html", [HTML, shell]],
  ["/usage.html", [HTML, shell]], // 旧 URL。既存のブックマーク向け
  ["/render.mjs", [JS, read("./render.mjs")]],
  ["/realtime.mjs", [JS, read("./realtime.mjs")]],
  ["/custom.mjs", [JS, read("./custom.mjs")]],
  ["/layout.mjs", [JS, read("./layout.mjs")]],
  ["/scrub.mjs", [JS, read("./scrub.mjs")]],
  ["/trend.mjs", [JS, read("./trend.mjs")]],
  ["/app.mjs", [JS, read("./public/app.mjs")]],
  ["/sw.js", [JS, read("./public/sw.js")]],
  [
    "/manifest.webmanifest",
    ["application/manifest+json", read("./public/manifest.webmanifest")],
  ],
  ...["icon-192.png", "icon-512.png", "icon-maskable-512.png", "apple-touch-icon.png"].map(
    (name) => [`/${name}`, ["image/png", read(`./public/${name}`)]],
  ),
]);

const server = http.createServer(async (req, res) => {
  const path = req.url.split("?", 1)[0];
  const send = (status, type, body, cache) => {
    res.writeHead(status, {
      "Content-Type": type,
      "Cache-Control": cache,
      "X-Content-Type-Options": "nosniff",
    });
    res.end(body);
  };

  const file = STATIC.get(path);
  if (file) {
    // 更新がすぐ届くよう、毎回サーバへ確認させる
    send(200, file[0], file[1], "no-cache");
    return;
  }
  if (path === "/api/layout") {
    // 画面のレイアウト情報。書き込みは同一オリジンからの JSON だけ受ける
    // （API キーはブラウザへ渡さず、ここで付けて aggregator へ中継する）
    try {
      if (req.method === "GET") {
        send(200, "application/json", JSON.stringify(await fetchLayout(baseUrl, apiKey)), "no-store");
        return;
      }
      if (req.method !== "PUT") {
        send(405, "text/plain; charset=utf-8", "method not allowed\n", "no-store");
        return;
      }
      const origin = req.headers.origin;
      if (origin && new URL(origin).host !== req.headers.host) {
        send(403, "text/plain; charset=utf-8", "forbidden\n", "no-store");
        return;
      }
      if (!(req.headers["content-type"] || "").startsWith("application/json")) {
        send(415, "text/plain; charset=utf-8", "unsupported media type\n", "no-store");
        return;
      }
      let size = 0;
      const chunks = [];
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 65536) {
          send(413, "text/plain; charset=utf-8", "too large\n", "no-store");
          return;
        }
        chunks.push(chunk);
      }
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        send(400, "text/plain; charset=utf-8", "invalid json\n", "no-store");
        return;
      }
      const { status, data } = await saveLayout(baseUrl, apiKey, body);
      send(status, "application/json", JSON.stringify(data ?? { detail: "upstream error" }), "no-store");
    } catch (err) {
      console.error("レイアウト情報の中継に失敗:", err.message);
      send(502, "text/plain; charset=utf-8", "upstream fetch failed\n", "no-store");
    }
    return;
  }
  if (path !== "/api/report" && path !== "/api/realtime" && path !== "/usage_tables.md") {
    send(404, "text/plain; charset=utf-8", "not found\n", "no-store");
    return;
  }
  try {
    if (path === "/api/realtime") {
      send(200, "application/json", JSON.stringify(await fetchRecent(baseUrl, apiKey)), "no-store");
      return;
    }
    const [{ body, daily, dailyDate, titleDate, collectedAt }, timeline] =
      await Promise.all([
        fetchLive(baseUrl, apiKey),
        path === "/api/report" ? fetchTimeline(baseUrl, apiKey) : null,
      ]);
    if (path === "/api/report") {
      send(200, "application/json", JSON.stringify({ body, titleDate, collectedAt, timeline }), "no-store");
    } else {
      // Python 版 main() のファイル出力に合わせ、末尾に "\n" を付ける
      send(200, "text/markdown; charset=utf-8", buildTables(daily, dailyDate) + "\n", "no-store");
    }
  } catch (err) {
    console.error("aggregator からの取得に失敗:", err.message);
    send(502, "text/plain; charset=utf-8", "upstream fetch failed\n", "no-store");
  }
});

server.listen(port, () => {
  console.log(`report-web listening on port ${port} (api: ${baseUrl})`);
});
