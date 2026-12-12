#!/usr/bin/env bash
# export-db.sh — 本番 DB（usage.db）のスナップショットをホスト側へエクスポートする
#
# 使い方:
#   scripts/export-db.sh [出力先ディレクトリ]    # 既定: ./backups
#
# 動作:
#   docker compose の app サービスを one-off コンテナとして起動し、SQLite の
#   backup API で /data/usage.db の一貫したスナップショットを、出力先に
#   usage-<YYYYMMDD-HHMMSS>.db（UTC。管理 API のバックアップと同じ命名）
#   として作成する。backup API はトランザクション整合性を保つため、
#   アプリ稼働中でも安全に実行できる。
#   作成後に PRAGMA integrity_check の結果と、レコード件数・日付範囲
#   （usage_records の occurred_at の最古〜最新）を表示する。
#
# 注意:
#   - docker compose が使えるホスト上で実行すること（スクリプトが自動で
#     リポジトリルートへ移動する）。
#   - 出力先ディレクトリには、コンテナの実行ユーザー（uid 10001）から
#     書き込めるよう a+w を付ける。ディレクトリ内の既存ファイルには影響しない。
#   - 既存の管理 API（POST /v1/admin/backup）はボリューム内にしか作れない。
#     ホスト側へファイルとして取り出す用途にはこのスクリプトを使う。
set -euo pipefail

cd "$(dirname "$0")/.."

OUT_DIR="${1:-./backups}"
mkdir -p "$OUT_DIR"
OUT_DIR="$(cd "$OUT_DIR" && pwd)"
chmod a+w "$OUT_DIR" 2>/dev/null || true

NAME="usage-$(date -u +%Y%m%d-%H%M%S).db"

echo "エクスポート中: /data/usage.db -> ${OUT_DIR}/${NAME}"
docker compose run --rm --no-deps -T \
  -v "${OUT_DIR}:/mnt" \
  -e EXPORT_NAME="${NAME}" \
  app python3 - <<'PYEOF' || { echo "エラー: エクスポートに失敗しました" >&2; exit 1; }
import os
import sqlite3
import sys

name = os.environ["EXPORT_NAME"]
dst_path = "/mnt/" + name

src = sqlite3.connect("file:/data/usage.db?mode=ro", uri=True)
dst = sqlite3.connect(dst_path)
try:
    src.backup(dst)
finally:
    dst.close()
    src.close()

chk = sqlite3.connect(f"file:{dst_path}?mode=ro", uri=True)
try:
    result = chk.execute("PRAGMA integrity_check").fetchone()[0]
    if result != "ok":
        print(f"エラー: integrity_check が失敗しました: {result}", file=sys.stderr)
        sys.exit(1)
    count, lo, hi = chk.execute(
        "SELECT COUNT(*), MIN(substr(occurred_at, 1, 10)),"
        " MAX(substr(occurred_at, 1, 10)) FROM usage_records"
    ).fetchone()
    tables = {r[0] for r in chk.execute(
        "SELECT name FROM sqlite_master WHERE type = 'table'")}
    extra = []
    for t in ("api_usage_daily", "api_cost_daily"):
        if t in tables:
            n = chk.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0]
            extra.append(f"  {t}: {n} 件")
finally:
    chk.close()

print("  integrity_check: ok")
if count:
    print(f"  usage_records: {count} 件（{lo} 〜 {hi}）")
else:
    print("  usage_records: 0 件")
for line in extra:
    print(line)
PYEOF

echo "保存しました: ${OUT_DIR}/${NAME}"
