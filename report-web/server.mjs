// AI使用量レポートの描画専用 Web アプリ。
//
// データは持たず、リクエストのたびに aggregator API から取得して
// 描画する（取得は最大2リクエスト、fetch.mjs）。描画仕様の正は
// report/usage_charts.py で、出力がバイト単位で一致することを
// フィクスチャ比較とローカル e2e で検証済み。
//
// 環境変数:
//   AGGREGATOR_BASE_URL  aggregator API の URL（例: http://app:8000）
//   AGGREGATOR_API_KEY   aggregator の API キー（サーバ側だけに置く）
//   PORT                 待ち受けポート（既定 8080）
import http from "node:http";
import { buildHtml, buildTables } from "./render.mjs";
import { fetchLive } from "./fetch.mjs";

const baseUrl = process.env.AGGREGATOR_BASE_URL;
const apiKey = process.env.AGGREGATOR_API_KEY;
const port = Number(process.env.PORT || 8080);

if (!baseUrl || !apiKey) {
  console.error(
    "AGGREGATOR_BASE_URL / AGGREGATOR_API_KEY が未設定です。終了します。",
  );
  process.exit(1);
}

const server = http.createServer(async (req, res) => {
  if (req.url !== "/" && req.url !== "/usage.html" && req.url !== "/usage_tables.md") {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("not found\n");
    return;
  }
  try {
    const { body, daily, dailyDate, titleDate } = await fetchLive(
      baseUrl,
      apiKey,
    );
    if (req.url === "/usage_tables.md") {
      res.writeHead(200, {
        "Content-Type": "text/markdown; charset=utf-8",
        "Cache-Control": "no-store",
      });
      // Python 版 main() のファイル出力に合わせ、末尾に "\n" を付ける
      res.end(buildTables(daily, dailyDate) + "\n");
    } else {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(buildHtml(body, titleDate));
    }
  } catch (err) {
    console.error("aggregator からの取得に失敗:", err.message);
    res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("upstream fetch failed\n");
  }
});

server.listen(port, () => {
  console.log(`report-web listening on port ${port} (api: ${baseUrl})`);
});
