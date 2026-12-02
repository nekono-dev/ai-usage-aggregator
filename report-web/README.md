# report-web

AI使用量レポートの描画専用 Web アプリ（Node.js、依存パッケージなし）。
データは持たず、リクエストのたびに aggregator API から取得して描画する。

- `GET /` または `GET /usage.html` — 週次・月次グラフの HTML
- `GET /usage_tables.md` — 日次表（Markdown）

描画仕様の正は `report/usage_charts.py`（Python 版）で、出力が
バイト単位で一致することをフィクスチャ比較とローカル e2e で検証済み。
データ取得は `group_by=day_model` の1リクエスト（日次表の対象日が
取得範囲外のときだけ追加で1リクエスト）。

## 環境変数

| 名前 | 内容 |
|---|---|
| `AGGREGATOR_BASE_URL` | aggregator API の URL（例: `http://app:8000`） |
| `AGGREGATOR_API_KEY` | aggregator の API キー。サーバ側だけに置き、ブラウザには渡さない |
| `PORT` | 待ち受けポート（既定 8080） |

## 起動

docker-compose では `report-web` サービスとして app の隣で動く
（外部公開は app と同様に cloudflared 経由の想定で、ポートは公開しない）。

単体では:

```bash
AGGREGATOR_BASE_URL=http://localhost:8000 AGGREGATOR_API_KEY=... node server.mjs
```
