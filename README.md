# ai-usage-aggregator

各種AIエージェントCLI（Claude Code / Codex / pi）のローカルセッションログから
トークン使用量を集計し、HTTP API で返すスタンドアロンアプリケーションです。
Ubuntu 上で Docker コンテナとして動作し、外部公開は Cloudflare Tunnel 経由、
API キー認証必須です。

## 構成

```
Claude Code / Codex / pi のセッションログ (JSONL)
        │  read-only マウント
        ▼
┌─────────────────────────────┐        ┌──────────────────┐
│ app コンテナ (FastAPI)      │◄───────│ cloudflared      │
│  - 1分ごとにログを走査      │  LAN内 │  コンテナ        │
│  - SQLite に蓄積            │ のみ   │  (Tunnel)        │
│  - /v1/report, /v1/summary  │        └────────┬─────────┘
└─────────────────────────────┘                 │ Cloudflare Tunnel
                                                ▼
                                        Muse（パーソナルエージェント）
                                        が API からデータを取得
```

- app の 8000 番ポートはホストにもインターネットにも公開しません
  （compose の `expose` のみ）。到達経路は同一 compose ネットワーク内の
  cloudflared から `http://app:8000` だけです。
- ログディレクトリは読み取り専用マウント、app コンテナは非root・
  `cap_drop: ALL`・`read_only: true` で動作します。

## 前提（Ubuntu）

Docker Engine と compose プラグインをインストールします。

```bash
sudo apt-get update
sudo apt-get install -y ca-certificates curl
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
sudo chmod a+r /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" \
  | sudo tee /etc/apt/sources.list.d/docker.list > /dev/null
sudo apt-get update
sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin
sudo usermod -aG docker $USER   # 再ログイン後に有効
```

## Cloudflare Tunnel の作成

1. [Cloudflare Zero Trust](https://one.dash.cloudflare.com/) ダッシュボードで
   Networks → Tunnels → Create a tunnel（Cloudflared）を選択
2. トンネル名を付け、表示されるトークン（`TUNNEL_TOKEN`）を控える
3. Public Hostname を追加:
   - Subdomain / Domain: 公開に使うホスト名（例: `usage.example.com`）
   - Service: Type `HTTP`、URL `app:8000`
     （cloudflared コンテナから見た app コンテナのアドレスです）

### 公開URLの形（サブドメイン / パス配下）

- **サブドメインのルート**（例: `https://usage.example.com/`）: そのまま
  動きます。追加設定は不要です。
- **パス配下**（例: `https://ai.example.com/usage/`）: Cloudflare Tunnel は
  パスを剥がさないため、リクエストは `/usage/healthz` の形でアプリに届き
  ます。アプリはプレフィックスを検出して剥がすので、この形でも動きます。
  - 検出は自動です（先頭セグメントの次が既知ルートの場合に剥がす）。
  - 確実に動かしたい場合は `.env` に `APP_BASE_PATH=/usage` を設定して
    ください（自動検出より優先されます）。
  - `X-Forwarded-Prefix` ヘッダが付いている場合もそれを使います。

## 起動手順

簡単な導入には `./install.sh`（clone、.env 生成、起動、
ヘルスチェックまで）があります。AI エージェントに対話形式で
導入・保守を任せる場合は `docs/agent-setup.md` が手順書です。

手動の場合は:

```bash
cp .env.example .env
# .env を編集: APP_API_KEY（openssl rand -hex 32 で生成）、TUNNEL_TOKEN、
# CLAUDE_LOG_DIR / CODEX_LOG_DIR / PI_LOG_DIR（ホスト側の実パス）、
# APP_UID / APP_GID（ログの所有ユーザーで実行した id -u / id -g）。
# GIT_REPO_URL は未指定でよい（公式リポジトリから取得する。認証不要）
docker compose up -d --build
docker compose ps        # app が healthy になることを確認
docker compose logs -f app
```

既存の `usage-data` ボリュームに SQLite データがある場合、`APP_UID` / `APP_GID` を
変更する前に、ボリューム内のディレクトリとファイルの所有者を新しい UID/GID に合わせてください。

## 疎通確認

ローカル（コンテナ内から）:

```bash
docker compose exec app python -c \
  "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:8000/healthz').read())"
# => b'{"status":"ok"}'
```

外部（Tunnel 経由、API キー付き）:

```bash
curl -H "Authorization: Bearer $APP_API_KEY" https://usage.example.com/v1/summary
```

## API リファレンス

認証: `Authorization: Bearer <APP_API_KEY>` または `X-API-Key: <APP_API_KEY>`。
`/healthz` のみ認証不要です。

### GET /healthz

```json
{"status": "ok"}
```

### POST /v1/usage/records

レコードを1件（オブジェクト）または複数件（配列）登録します。
`source_id` が重複するものはスキップされます。

```bash
curl -X POST -H "Authorization: Bearer $APP_API_KEY" -H 'Content-Type: application/json' \
  https://usage.example.com/v1/usage/records \
  -d '{"source_id":"manual:2026-11-21:1","occurred_at":"2026-11-21T00:00:00+00:00",
       "agent":"manual","provider":"anthropic","model":"claude-sonnet-5-5",
       "input_tokens":1000,"output_tokens":200,"cache_read_tokens":0,"cache_write_tokens":0}'
# => {"inserted":1,"skipped":0}
```

### GET /v1/report?from=YYYY-MM-DD&to=YYYY-MM-DD&group_by=day|model|agent

期間内の集計（トークン内訳合計 + 概算コストUSD）を返します。
日付は日本時間の暦日（0時区切り）です。
`from` / `to` を省略すると直近30日、`group_by` の既定は `day` です。

```bash
curl -H "Authorization: Bearer $APP_API_KEY" \
  "https://usage.example.com/v1/report?group_by=model"
```

### GET /v1/timeline?hours=24&bucket_minutes=1

直近 `hours` 時間（1〜48、既定24）の利用を、`bucket_minutes` 分（1〜60、
既定1）ごと・モデル別に返します。`now` / `from` / `start` は epoch 秒で、
利用のない区切りは含みません。レポート画面の日次タブが使います。

```json
{"now":1798218000,"from":1798131600,"bucket_sec":60,
 "rows":[{"start":1798217940,"model":"claude-opus-5-6",
          "total_tokens":123456,"api_equivalent_cost_usd":0.12}]}
```

### GET / PUT /v1/report-layout

レポート画面のレイアウト情報（カスタム配置、グラフの並び、見ていたタブ、
利用量／金額、凡例の選択、日次の期間と更新間隔）を SQLite に保存し、
端末をまたいで共有します。未保存のとき `layout` は `null` です。
PUT は `{"patch": {...}}` の項目単位更新で、渡した項目だけを置き換えます。
別端末で別の項目を変えても上書きし合わず、同じ項目は後から届いた値が
残ります。`create_only: true` は旧 localStorage 値の移行用で、既に
保存済みなら何も変えず現行値を返します。

### GET /v1/summary

直近7日 / 30日の合計とモデル別内訳を返します。日次レポート用に主に使う想定です。

```bash
curl -H "Authorization: Bearer $APP_API_KEY" https://usage.example.com/v1/summary
```

概算コストは `app/prices.py` の単価表（モデルごとの input / output /
cache_read / cache_write、USD/1Mトークン）で計算します。単価表に無いモデルは
ファミリー別の代替単価（Claude 系は Sonnet、GPT / Codex 系は Sol の単価）で
計算し、モデル別の内訳には `price_source: "fallback"` が付きます（単価表の
単価で計算した場合は `"table"`）。コスト 0 のまま集計から漏れるモデルは
ありません。

### 課金種別（billing）とコストの意味

各レコードは課金種別 `billing`（`api` / `subscription` / `unknown`）を持ちます。

- `api`: API 課金で使った分。`api_cost_usd` に集計されます。
- `subscription`: サブスクリプション契約（Claude Pro、ChatGPT Plus 等）の枠を
  消費した分。**API 使用量ではなく、API 請求も発生しません。**
- コレクタが取り込むレコードは既定で `subscription` です
  （`COLLECTOR_BILLING` で変更可）。

レスポンスの `api_equivalent_cost_usd` は、全レコードを API リスト価格で
換算した**参考値**です。サブスク利用分を「API で処理した場合いくらか」の
比較に使うためのもので、実際の支出ではありません。

### GET /v1/api-usage?from=YYYY-MM-DD&to=YYYY-MM-DD&group_by=day|model|provider

公式 Admin API から同期した API 利用の実績（トークンと実コスト）を返します。
詳細は次節。ローカルログ計測とは別プレーンで、合算はしません。

`GET /v1/summary` にも `api_official` セクションとして直近7日 / 30日の
プロバイダ別実績が入ります。

## API 計測（公式 Admin API 同期）

このアプリは2つの計測を持ち、混ぜません。

- **サブスクリプション計測**: ローカルログのコレクタ（従来どおり）。
  サブスクリプション契約の枠消費を測ります
- **API 計測**: プロバイダ公式の Usage / Cost API を定期同期し、API 課金の
  実績（トークン量と実コスト）を測ります。API 利用はローカルログにも
  現れるため、同じ利用を二重に数えないよう保存先を分けています。
  API 利用の正本は公式側です

仕組み:

- `.env` に `ANTHROPIC_ADMIN_KEY` / `OPENAI_ADMIN_KEY` を設定した
  プロバイダだけが同期対象です（未設定なら同期しません）
- 同期は起動時と `PROVIDER_SYNC_INTERVAL_SEC`（既定3600秒）ごと。
  `POST /v1/admin/sync` でも即時実行できます
- 毎回、直近 `PROVIDER_SYNC_DAYS`（既定35日）を取り直して upsert します。
  公式コストは約24時間遅れて確定し、約30日遡って改訂されるためです
- 日付はプロバイダのバケット（UTC の暦日）です。ローカルログ計測
  （日本時間の暦日）とは9時間ずれます
- 同期状態は `GET /v1/admin/status` の `provider_sync` で確認できます。
  キー自体はどのレスポンスにも含まれません

Admin キーについて:

- Anthropic: Claude Console の組織設定で発行する Admin API キー
  （`sk-ant-admin…`）。Usage は `/v1/organizations/usage_report/messages`、
  Cost は `/v1/organizations/cost_report` を使います
- OpenAI: platform.openai.com の Settings → Admin keys で発行する
  Admin キー（`sk-admin…`）。Usage は `/v1/organization/usage/completions`、
  Cost は `/v1/organization/costs` を使います
- どちらのキーも組織の管理者権限で発行するもので、通常の API キーや
  サブスクリプション契約（Claude Pro / ChatGPT Plus）だけでは読めません。
  アプリのコンテナから両社の API へ外向き HTTPS が必要です

### 管理 API（/v1/admin/*）

運用・メンテナンス用です。認証は通常の API と同じキーです。

- `GET /v1/admin/status` : 稼働中バージョン（ビルド時の git コミット）、
  DB のレコード数とサイズ、最終収集時刻、メンテナンス状態、更新状況
- `POST /v1/admin/collect` : ログ収集を即時実行。`?max_age_sec=0.5` のように
  付けると、前回の収集からその秒数以内か、収集の実行中なら何もせずに返す
- `POST /v1/admin/backup` : SQLite のバックアップを DB と同じボリュームの
  `backups/` に作成。`GET /v1/admin/backups` で一覧
- `POST /v1/admin/maintenance` `{"enabled": true|false}` :
  メンテナンスモード切替。有効中は `/healthz` と管理 API 以外に 503 を返す
- `POST /v1/admin/update` `{"ref": "main"}` : 更新リクエストを記録する
  （`ref` は `main` / `develop` / `vX.Y.Z` のみ）。実際の更新は updater が実行
- `GET /v1/admin/update` : 保留中のリクエストと直近の更新結果

## セルフアップデート（updater サイドカー）

アプリ本体は最小権限（非root、read_only、cap_drop ALL）を維持し、
コンテナの再作成が要る処理は専任の updater コンテナが担います。

1. 管理 API で更新リクエストを受けると、アプリは共有ボリューム
   （`control`）の `update-request.json` に意図を記録するだけです
2. updater がそれを検出し、固定手順のみを実行します:
   updater 自身のコンテナラベルから compose プロジェクト名を特定 →
   専用ボリューム内の自前クローンを `git fetch` して対象 ref を
   チェックアウト → DB をバックアップ → `app` と `report-web` のうち
   稼働中のものを `docker compose build`（コミットハッシュを
   バージョンとして埋め込み）→ `docker compose up -d`
   → HTTP で疎通確認。ブランチのチェックアウトは通常
   `pull --ff-only` で進め、リモートの履歴が書き換えられて分岐していた
   場合は `origin` の向き先へ `reset --hard` して自動追従します
   （ロールバック用に旧コミットは保持されます）。compose は
   プロジェクトディレクトリを cwd に実行し、ログディレクトリの
   マウント元は稼働中コンテナから引き継ぎます
3. ビルドや疎通に失敗したら、更新前のイメージに戻して起動し直します
   （自動ロールバック）。DB の中身は戻しません。必要なら更新前の
   バックアップ（`backups/pre-update-*.db`、直近5件）から復元します
4. 進行と結果は `update-status.json` に書かれ、`GET /v1/admin/status` や
   `GET /v1/admin/update` から確認できます。処理済みリクエストは
   `control/history/` に残ります

安全策:

- docker.sock を持つのは updater だけです。updater はネットワークの
  受付を一切せず、任意コマンド実行の口もありません
- 更新対象は `main` / `develop` / `vX.Y.Z` タグのみ。同時実行はなく、
  リクエストは10分で失効します
- ソースは updater 専用ボリューム（`source`）内の自前クローンで管理
  します。ホストのチェックアウトはブートストラップ専用で、updater は
  それを切り替えません（手動の git 操作と競合しません）
- クローンの取得元は `.env` の `GIT_REPO_URL`（未指定なら公式
  リポジトリ）。このリポジトリは公開前提のため、clone / fetch に
  認証情報は不要です
- この機能の初回有効化と、updater 自体の更新だけは手動です
  （ホストのチェックアウトで `git pull` して
  `docker compose up -d --build updater`）。以降の `app` と
  `report-web` の更新はリクエスト経由か、下記の自動更新でできます
- 動作確認だけしたい場合は `.env` に `UPDATER_DRY_RUN=1` を設定すると、
  updater が git / docker を実行せず成功扱いで状態だけ進めます

レポート画面ではタイトルの横に稼働版を `YYYY.MM.DD_rZZ` で表示します。
日付はコミットの作成を確定した時刻（コミッター日時）の日本時間で、
番号はデプロイ対象の first-parent 履歴で同日の何番目かを表します。
手動ビルドでも表示するには、ビルド対象のチェックアウトで以下を実行します。

```sh
GIT_COMMIT="$(git rev-parse --short=12 HEAD)" \
GIT_RELEASE="$(python3 updater/version.py)" docker compose up -d --build
```

### main の自動反映（任意）

`.env` に `AUTO_UPDATE=1` を設定し、ホストのチェックアウトで
`git pull` してから `docker compose up -d --build updater` を実行すると、
updater が `AUTO_UPDATE_INTERVAL_SEC`（既定300秒、下限60秒）ごとに `main` を
確認し、稼働中の版と違えば上記と同じ手順で更新します。既定は無効です。

- `main` へのマージがそのまま稼働環境へ反映されます。更新後の確認は
  HTTP の応答だけなので、内容の確認はマージ前に済ませてください
- 同じコミットは一度しか試しません。失敗した版は、`main` が次に進むまで
  再試行しません。一時的な原因で失敗した場合は `POST /v1/admin/update` で
  やり直せます
- 更新前の DB バックアップか、戻すためのイメージの確保に失敗したときは、
  更新を中止します（手動更新では記録を残して続行します）
- メンテナンスモード中と、`app` を止めている間は確認しません
- 手動で `develop` やタグへ切り替えた場合も、`main` が次に進むと `main` に
  戻ります。別の版で固定したいときは無効にしてください
- 結果は `GET /v1/admin/update` の `last_status` で確認できます
  （自動更新の `request_id` は `auto-` で始まります）
- updater 自身、`cloudflared`、新しく増えたサービスは対象外です。
  これらはホストで手動更新します

## ログの取り込み仕様

アプリ起動中、`COLLECT_INTERVAL_SEC`（既定60秒）ごとに
`LOG_DIRS` で指定したディレクトリ配下の `**/*.jsonl` を走査します。

- Claude Code: `type == "assistant"` 行の `message.usage` を集計
- Codex: `token_count` イベントの `last_token_usage` を集計
  （input_tokens に含まれる cached 分は cache_read に振り分けて格納）
- pi: assistant メッセージの `usage`（input / output / cacheRead / cacheWrite）を集計

重複排除はレコードの `source_id`（UNIQUE 制約）で行うため、再走査しても
二重登録されません。

## レポート生成

実測データから日次テーブルと週次・月次グラフを生成するスクリプト
（`report/usage_charts.py`）を同梱している。導入・生成・配信の手順は
エージェント向けスキル `skills/usage-report/SKILL.md` に従う。

## セキュリティ注意

- ポートを直接公開しないでください。外部公開は Cloudflare Tunnel 経由のみです。
- `APP_API_KEY` は推測できない値を生成し（`openssl rand -hex 32`）、
  `.env` はリポジトリにコミットしないでください（`.gitignore` 済み）。
- API キーを Muse（パーソナルエージェント）へ渡すときは、安全な手段
  （暗号化された保管・受け渡し）を使ってください。平文のメールや
  チャットへの貼り付けは避けてください。
- `TUNNEL_TOKEN` も同様に秘密情報です。漏れた場合は Zero Trust
  ダッシュボードでトンネルを作り直してください。
