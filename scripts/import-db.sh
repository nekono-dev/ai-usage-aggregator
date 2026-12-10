#!/usr/bin/env bash
# import-db.sh — バックアップファイルで本番 DB（usage.db）を置き換える
#
# 使い方:
#   scripts/import-db.sh <バックアップファイル>
#
# 動作（順に実行し、失敗した時点で中断する）:
#   1. 対象ファイルの存在確認
#   2. 対象ファイルを読み取り専用で検証する（PRAGMA integrity_check と
#      レコード件数・日付範囲）。壊れている場合は DB に一切触れずに中断する
#   3. 現在の DB を ./backups/pre-import-<YYYYMMDD-HHMMSS>.db（UTC）へ
#      export-db.sh と同じ方式で自動バックアップする
#   4. app サービスを停止する
#   5. /data/usage.db を対象ファイルで置き換え、usage.db-wal / usage.db-shm /
#      usage.db-journal が残っていれば除去する
#   6. app サービスを起動し、/healthz の応答とレコード件数・日付範囲を表示する
#
# 注意:
#   - 手順 4 以降で失敗した場合、app は停止したままになることがある。
#     その場合は手順 3 のバックアップファイルを指定して本スクリプトを
#     再実行すれば置き換え前の状態に戻せる。app を起動するだけなら
#     docker compose up -d app でよい。
#   - docker compose が使えるホスト上で実行すること（スクリプトが自動で
#     リポジトリルートへ移動する）。
set -euo pipefail

cd "$(dirname "$0")/.."

if [ $# -ne 1 ]; then
  echo "使い方: $0 <バックアップファイル>" >&2
  exit 2
fi

# --- 1. 対象ファイルの存在確認 -------------------------------------------
SRC_FILE="$1"
if [ ! -f "$SRC_FILE" ]; then
  echo "エラー: ファイルが見つかりません: ${SRC_FILE}" >&2
  exit 1
fi
SRC_DIR="$(cd "$(dirname "$SRC_FILE")" && pwd)"
SRC_NAME="$(basename "$SRC_FILE")"

BACKUP_DIR="./backups"
mkdir -p "$BACKUP_DIR"
BACKUP_DIR="$(cd "$BACKUP_DIR" && pwd)"
chmod a+w "$BACKUP_DIR" 2>/dev/null || true
PRE_NAME="pre-import-$(date -u +%Y%m%d-%H%M%S).db"

# --- 2. 対象ファイルの検証（読み取り専用） --------------------------------
echo "== 対象ファイルを検証中: ${SRC_DIR}/${SRC_NAME}"
docker compose run --rm --no-deps -T \
  -v "${SRC_DIR}:/mnt:ro" \
  -e IMPORT_NAME="${SRC_NAME}" \
  app python3 - <<'PYEOF' || { echo "エラー: 対象ファイルの検証に失敗しました。DB は変更されていません" >&2; exit 1; }
import os
import sqlite3
import sys

path = "/mnt/" + os.environ["IMPORT_NAME"]
try:
    conn = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    try:
        result = conn.execute("PRAGMA integrity_check").fetchone()[0]
        if result != "ok":
            print(f"エラー: integrity_check が失敗しました: {result}", file=sys.stderr)
            sys.exit(1)
        tables = {r[0] for r in conn.execute(
            "SELECT name FROM sqlite_master WHERE type = 'table'")}
        if "usage_records" not in tables:
            print("エラー: usage_records テーブルがありません", file=sys.stderr)
            sys.exit(1)
        count, lo, hi = conn.execute(
            "SELECT COUNT(*), MIN(substr(occurred_at, 1, 10)),"
            " MAX(substr(occurred_at, 1, 10)) FROM usage_records"
        ).fetchone()
    finally:
        conn.close()
except sqlite3.Error as e:
    print(f"エラー: DB として読み込めません: {e}", file=sys.stderr)
    sys.exit(1)

print("  integrity_check: ok")
if count:
    print(f"  usage_records: {count} 件（{lo} 〜 {hi}）")
else:
    print("  usage_records: 0 件")
PYEOF

# --- 3. 現在の DB を自動バックアップ ---------------------------------------
echo "== 現在の DB をバックアップ中: ${BACKUP_DIR}/${PRE_NAME}"
docker compose run --rm --no-deps -T \
  -v "${BACKUP_DIR}:/mnt" \
  -e EXPORT_NAME="${PRE_NAME}" \
  app python3 - <<'PYEOF' || { echo "エラー: 置き換え前バックアップに失敗しました。DB は変更されていません" >&2; exit 1; }
import os
import sqlite3

src = sqlite3.connect("file:/data/usage.db?mode=ro", uri=True)
dst = sqlite3.connect("/mnt/" + os.environ["EXPORT_NAME"])
try:
    src.backup(dst)
finally:
    dst.close()
    src.close()
print("  バックアップ完了")
PYEOF

# --- 4. app を停止 ----------------------------------------------------------
echo "== app を停止中"
if ! docker compose stop app; then
  echo "エラー: app の停止に失敗しました。以降の手順は実行していません" >&2
  echo "  置き換え前バックアップ: ${BACKUP_DIR}/${PRE_NAME}" >&2
  exit 1
fi

# --- 5. DB ファイルを置き換え ----------------------------------------------
echo "== DB を置き換え中: ${SRC_NAME} -> /data/usage.db"
docker compose run --rm --no-deps -T \
  -v "${SRC_DIR}:/mnt:ro" \
  -e IMPORT_NAME="${SRC_NAME}" \
  app python3 - <<'PYEOF' || { echo "エラー: DB の置き換えに失敗しました" >&2; echo "  app は停止したままです。DB の状態が不定の可能性があります" >&2; echo "  置き換え前の DB は ${BACKUP_DIR}/${PRE_NAME} にあります。本スクリプトにそのファイルを指定して再実行すると戻せます" >&2; exit 1; }
import os
import shutil

src = "/mnt/" + os.environ["IMPORT_NAME"]
dst = "/data/usage.db"
shutil.copyfile(src, dst)
for suffix in ("-wal", "-shm", "-journal"):
    p = dst + suffix
    if os.path.exists(p):
        os.remove(p)
        print(f"  除去: {p}")
print("  置き換え完了")
PYEOF

# --- 6. app を起動して確認 ---------------------------------------------------
echo "== app を起動中"
if ! docker compose up -d app; then
  echo "エラー: app の起動に失敗しました。app は停止したままです" >&2
  echo "  ログ確認: docker compose logs app" >&2
  echo "  置き換え前バックアップ: ${BACKUP_DIR}/${PRE_NAME}" >&2
  exit 1
fi

healthy=0
for _ in $(seq 1 30); do
  if docker compose exec -T app python3 -c \
      "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/healthz', timeout=3)" \
      >/dev/null 2>&1; then
    healthy=1
    break
  fi
  sleep 2
done
if [ "$healthy" -ne 1 ]; then
  echo "エラー: app は起動しましたが /healthz が 60 秒以内に応答しませんでした" >&2
  echo "  ログ確認: docker compose logs app" >&2
  echo "  置き換え前バックアップ: ${BACKUP_DIR}/${PRE_NAME}" >&2
  exit 1
fi
echo "  ヘルスチェック: ok"

docker compose exec -T app python3 - <<'PYEOF'
import sqlite3

conn = sqlite3.connect("file:/data/usage.db?mode=ro", uri=True)
try:
    count, lo, hi = conn.execute(
        "SELECT COUNT(*), MIN(substr(occurred_at, 1, 10)),"
        " MAX(substr(occurred_at, 1, 10)) FROM usage_records"
    ).fetchone()
finally:
    conn.close()

if count:
    print(f"  usage_records: {count} 件（{lo} 〜 {hi}）")
else:
    print("  usage_records: 0 件")
PYEOF

echo "インポート完了"
echo "  置き換え前バックアップ: ${BACKUP_DIR}/${PRE_NAME}"
