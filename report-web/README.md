# report-web

AI使用量レポートの描画専用 Web アプリ（Node.js、依存パッケージなし）。
データは持たず、リクエストのたびに aggregator API から取得して描画する。

- `GET /` または `GET /index.html` — 週次・月次グラフの画面。旧 URL の
  `GET /usage.html` も同じ画面を返す
- `GET /api/report` — 画面が使うデータ（JSON）
- `GET /api/realtime` — ログを収集してから、直近1時間分だけを返す（JSON）。
  短い間隔の更新用
- `GET /usage_tables.md` — 日次表（Markdown）

画面はページを読み直さずに動く（SPA）。枠を表示してから `/api/report` を
取得し、ブラウザ側の `render.mjs` でグラフ部分だけを差し替える。表示中は
1分ごと、または「更新」ボタンで取り直す。見出しの下のデータ時点は、app が
最後にログを収集した時刻（日本時間）。

見ていたタブ、利用量／金額、推移のモデル、リアルタイム表示の期間と更新間隔は
端末ごとに localStorage へ保存し、次に開いたときに同じ表示へ戻す。

「リアルタイム」タブを表示している間は、期間ボタンの右で指定した秒数ごと
（1〜3600秒、既定60秒、端末ごとに記憶）に更新する。60秒より短くすると、
その間隔で app にログを収集させて直近分だけを取り直す。画面を閉じて
いる間の収集は、app の `COLLECT_INTERVAL_SEC` のまま変わらない。

「リアルタイム」タブ（`realtime.mjs`）は、直近1〜24時間の利用をモデル別の
積み上げ棒で表示する。データは `/v1/timeline` から1分ごとで取り、期間に
応じた刻み（1時間表示なら1分）へブラウザ側でまとめる。横軸の右端は現在時刻で、
更新のたびに棒全体が左へ流れる。棒を押すか、グラフを横になぞると、
その時間帯のモデル別の内訳を下に表示する。Python 版にはない、Web アプリ版だけの機能。

ホーム画面に追加してアプリとして使える（PWA）。通信できないときは、端末に
保存した前回のデータを表示する。追加には HTTPS での公開が必要。

すべて `/` 直下のパスで配るため、公開時はサブドメインのルートを割り当て、
Cloudflare Tunnel の公開先の Path は空欄にする（パス配下での公開には非対応）。

描画仕様の正は `report/usage_charts.py`（Python 版）で、その出力と
`buildHtml` / `buildTables` の出力をバイト単位で一致させる（Web アプリ版の枠
`buildShell` は対象外）。
データ取得は `group_by=day_model` の1リクエスト（日次表の対象日が
取得範囲外のときだけ追加で1リクエスト）と、データ時点を得るための
`/v1/admin/status`、リアルタイム表示用の `/v1/timeline` の各1リクエスト。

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
