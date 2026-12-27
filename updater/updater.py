#!/usr/bin/env python3
"""ai-usage-aggregator のセルフアップデート実行役（updater サイドカー）。

アプリ本体は最小権限のままにし、コンテナの再作成が要る処理だけを
このサイドカーが担う。ネットワークの受付は一切しない。

ソースはホストのチェックアウトではなく、updater 専用ボリューム内の
自前クローン（PROJECT_DIR）を使う。ホスト側の git 状態に干渉されず、
手動の git 操作で更新が壊れることもない。クローンが無ければ
GIT_REPO_URL から初回 clone する。このリポジトリは公開前提のため、
clone / fetch に認証は不要（URL は差し替え可能）。

動作:
- CONTROL_DIR（アプリと共有するボリューム）の update-request.json を監視
- AUTO_UPDATE=1 のときは AUTO_UPDATE_INTERVAL_SEC ごとに origin の main を
  確認し、稼働中の版と違えばリクエストと同じ手順で更新する。同じコミットは
  一度しか試さない（壊れた版の再ビルドを繰り返さないため）
- リクエストが来たら固定手順のみ実行する（任意コマンド実行はしない）
  1. updater 自身のコンテナラベルから compose プロジェクト名を特定
  2. 自前クローンを fetch して対象 ref（main / develop / vX.Y.Z のみ）を
     チェックアウト。ブランチは pull --ff-only を試み、分岐していたら
     （履歴の書き換え等）origin の向き先へ reset --hard で自動追従する
  3. 稼働中のイメージに別名（:pre-update）を付けて残し、DB をバックアップ（自動更新では失敗したら更新を中止する）
  4. app と report-web のうち稼働中のものを docker compose build
     （GIT_COMMIT を埋め込み）→ up -d。
     compose はプロジェクトディレクトリを cwd にして実行し、ログ
     ディレクトリのマウント元は稼働中コンテナから引き継ぐ
  5. HTTP で疎通確認。失敗したら更新前のイメージに戻して起動し直す
     （ロールバック。再ビルドしないので、通信できなくても戻せる）
- 進行状況と結果は update-status.json に書き、アプリの管理 API から読める
- 処理済みリクエストは history/ へ移し、同じ request_id は二度実行しない
- リクエストの有効期限は REQUEST_TTL_SEC（既定 600 秒）。過ぎたものは失効扱い
- UPDATER_DRY_RUN=1 のときは git / docker を実行せず、成功扱いで状態だけ進める
"""
from __future__ import annotations

import json
import os
import re
import shutil
import socket
import subprocess
import sys
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

from version import git_release

CONTROL_DIR = Path(os.environ.get("CONTROL_DIR", "/control"))
PROJECT_DIR = Path(os.environ.get("PROJECT_DIR", "/src/repo"))
REPO_URL = os.environ.get("GIT_REPO_URL") or \
    "https://github.com/nekono-dev/ai-usage-aggregator.git"
# 更新対象のサービスと、更新後の疎通確認に使う URL
HEALTH_URLS = {
    "app": os.environ.get("APP_HEALTH_URL", "http://app:8000/healthz"),
    "report-web": os.environ.get("REPORT_WEB_HEALTH_URL",
                                 "http://report-web:8080/"),
}
POLL_INTERVAL_SEC = float(os.environ.get("POLL_INTERVAL_SEC", "5"))
REQUEST_TTL_SEC = float(os.environ.get("REQUEST_TTL_SEC", "600"))
HEALTH_TIMEOUT_SEC = float(os.environ.get("HEALTH_TIMEOUT_SEC", "120"))
DRY_RUN = os.environ.get("UPDATER_DRY_RUN", "") not in ("", "0", "false")
AUTO_UPDATE = os.environ.get("AUTO_UPDATE", "") not in ("", "0", "false")
# 短すぎる指定で GitHub へ負荷をかけないよう、下限を 60 秒にする
AUTO_UPDATE_INTERVAL_SEC = max(
    60.0, float(os.environ.get("AUTO_UPDATE_INTERVAL_SEC") or "300"))
AUTO_UPDATE_REF = "main"

REQUEST_FILE = CONTROL_DIR / "update-request.json"
STATUS_FILE = CONTROL_DIR / "update-status.json"
STATE_FILE = CONTROL_DIR / "updater-state.json"
LOG_FILE = CONTROL_DIR / "updater.log"
HISTORY_DIR = CONTROL_DIR / "history"
MAINTENANCE_FILE = CONTROL_DIR / "maintenance.json"

_ALLOWED_REF = re.compile(r"^(main|develop|v\d+\.\d+\.\d+)$")
_GIT = ["git", "-c", f"safe.directory={PROJECT_DIR}", "-C", str(PROJECT_DIR)]

# 公開リポジトリ前提のため、git の clone / fetch に認証は不要。
_git_env: dict = {}


def ensure_clone() -> tuple[bool, str]:
    """自前クローンが無ければ GIT_REPO_URL から clone する。

    PROJECT_DIR（例 /src/repo）の親が専用ボリューム。PROJECT_DIR 直下
    には .env がファイルマウントされていて clone 先にできないため、
    隣に clone してから中身（.git 含む）を移す。.env はリポジトリに
    含まれないので衝突しない。
    """
    if (PROJECT_DIR / ".git").is_dir():
        return True, ""
    if not REPO_URL:
        return False, "GIT_REPO_URL is not set (cannot clone)"
    tmp = PROJECT_DIR.parent / "clone-tmp"
    try:
        if tmp.exists():
            shutil.rmtree(tmp)
        code, out = run(["git", "clone", REPO_URL, str(tmp)],
                        env_extra=_git_env, timeout=600)
        if code != 0:
            return False, f"git clone failed: {out}"
        PROJECT_DIR.mkdir(parents=True, exist_ok=True)
        for item in tmp.iterdir():
            item.rename(PROJECT_DIR / item.name)
        tmp.rmdir()
        log(f"cloned {REPO_URL} into {PROJECT_DIR}")
        return True, ""
    except OSError as e:
        return False, f"clone staging failed: {e}"
    finally:
        if tmp.exists():
            shutil.rmtree(tmp, ignore_errors=True)


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def log(message: str) -> None:
    line = f"{now_iso()} {message}"
    print(line, flush=True)
    try:
        CONTROL_DIR.mkdir(parents=True, exist_ok=True)
        with LOG_FILE.open("a", encoding="utf-8") as f:
            f.write(line + "\n")
    except OSError:
        pass


def write_json_atomic(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    tmp.replace(path)


def read_json(path: Path) -> dict | None:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None


def set_status(request_id: str, state: str, **extra) -> None:
    status = {"request_id": request_id, "state": state, "updated_at": now_iso()}
    status.update(extra)
    write_json_atomic(STATUS_FILE, status)
    log(f"request {request_id}: {state} {extra if extra else ''}")


def _state_list(key: str) -> list[str]:
    return list((read_json(STATE_FILE) or {}).get(key, []))


def _remember(key: str, value: str) -> None:
    """状態ファイルの key の一覧へ value を足す（直近 50 件だけ残す）。"""
    values = _state_list(key)
    if value in values:
        return
    state = read_json(STATE_FILE) or {}
    state[key] = (values + [value])[-50:]
    write_json_atomic(STATE_FILE, state)


def processed_ids() -> list[str]:
    return _state_list("processed")


def mark_processed(request_id: str) -> None:
    _remember("processed", request_id)


def archive_request(request_id: str) -> None:
    try:
        HISTORY_DIR.mkdir(parents=True, exist_ok=True)
        if REQUEST_FILE.exists():
            REQUEST_FILE.replace(HISTORY_DIR / f"{request_id}.json")
    except OSError as e:
        log(f"archive failed: {e}")


def run(cmd: list[str], env_extra: dict | None = None, timeout: int = 1800,
        cwd: str | None = None, stdout_only: bool = False) -> tuple[int, str]:
    env = dict(os.environ)
    if env_extra:
        env.update(env_extra)
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout,
                          env=env, cwd=cwd)
    if stdout_only and proc.returncode == 0:
        # 出力を値として読む場合。警告（stderr）を混ぜず、切り詰めもしない
        return 0, proc.stdout.strip()
    out = (proc.stdout + proc.stderr).strip()
    return proc.returncode, out[-500:]


def git(*args: str) -> tuple[int, str]:
    return run(_GIT + list(args), env_extra=_git_env, timeout=300)


def _inspect(target: str, template: str) -> str:
    code, out = run(["docker", "inspect", "--format", template, target],
                    timeout=60, stdout_only=True)
    return out if code == 0 else ""


def discover_project() -> str | None:
    """updater 自身のコンテナのラベルから compose プロジェクト名を特定する。

    プロジェクト名がずれると別プロジェクトとして作り直してしまうため、
    推測ではなく実行中コンテナの実績値を使う。同じホストに app という名前の
    サービスを持つ別プロジェクトがあっても取り違えないよう、自分を基準にする。
    """
    return _inspect(
        socket.gethostname(),
        '{{ index .Config.Labels "com.docker.compose.project" }}') or None


def service_container(project: str, service: str) -> str | None:
    code, out = run(["docker", "ps", "-q",
                     "--filter", f"label=com.docker.compose.project={project}",
                     "--filter", f"label=com.docker.compose.service={service}",
                     "--filter", "label=com.docker.compose.oneoff=False"],
                    timeout=60, stdout_only=True)
    if code != 0 or not out:
        return None
    return out.splitlines()[0].strip()


def running_services(project: str) -> dict[str, dict]:
    """更新対象のうち稼働中のサービスと、その版・イメージを返す。

    version はビルド時に埋め込んだコミット。手動ビルド等で不明なら空。
    """
    services = {}
    for name in HEALTH_URLS:
        container = service_container(project, name)
        if not container:
            continue
        env = _inspect(container, "{{ json .Config.Env }}")
        try:
            values = dict(e.split("=", 1) for e in json.loads(env or "[]"))
        except ValueError:
            values = {}
        version = values.get("APP_VERSION", "")
        services[name] = {
            "version": version if re.fullmatch(r"[0-9a-f]{7,40}", version) else "",
            "image_id": _inspect(container, "{{ .Image }}"),
            "image_name": _inspect(container, "{{ .Config.Image }}"),
        }
    return services


def is_current(services: dict[str, dict], commit: str) -> bool:
    """稼働中の全サービスが commit からビルドされたものなら True。"""
    return bool(services) and all(
        s["version"] and commit.startswith(s["version"])
        for s in services.values())


# compose ファイルのログディレクトリは ${CLAUDE_LOG_DIR:-./logs/claude} の
# ように相対パスが既定で、updater 内から compose を実行すると解決先が
# ずれる。稼働中コンテナの実マウント元（ホスト絶対パス）を環境変数で
# 明示し、再作成後も同じマウントになるよう引き継ぐ。
_LOG_MOUNT_ENVS = {"/logs/claude": "CLAUDE_LOG_DIR",
                   "/logs/codex": "CODEX_LOG_DIR",
                   "/logs/pi": "PI_LOG_DIR"}
_RUNTIME_ENV: dict = {}


def discover_log_env(project: str) -> dict:
    container = service_container(project, "app")
    if not container:
        return {}
    out = _inspect(container, "{{ json .Mounts }}")
    try:
        mounts = json.loads(out)
    except json.JSONDecodeError:
        return {}
    envs = {}
    for m in mounts:
        var = _LOG_MOUNT_ENVS.get(m.get("Destination", ""))
        if var and m.get("Source"):
            envs[var] = m["Source"]
    return envs


def compose(project: str, *args: str, env_extra: dict | None = None,
            stdout_only: bool = False) -> tuple[int, str]:
    merged = dict(_RUNTIME_ENV)
    if env_extra:
        merged.update(env_extra)
    return run(["docker", "compose", "-p", project, *args], env_extra=merged,
               timeout=1800, cwd=str(PROJECT_DIR), stdout_only=stdout_only)


def wait_health(url: str) -> bool:
    deadline = time.time() + HEALTH_TIMEOUT_SEC
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=5) as resp:
                if resp.status == 200:
                    return True
        except Exception:
            pass
        time.sleep(3)
    return False


def checkout_ref(ref: str) -> tuple[int, str, str]:
    """ref をチェックアウトし、(終了コード, 出力, 補足) を返す。

    ブランチは通常 pull --ff-only で進める。リモート側の履歴が書き換え
    られて分岐していた場合は、デプロイ専用クローンである前提で
    origin/<ref> へ reset --hard して自動追従する（補足にその旨を返す）。
    ロールバックは呼び出し側が旧 HEAD を保持して行うため、reset しても
    旧コミットへは戻れる。
    """
    code, out = git("fetch", "--tags", "origin")
    if code != 0:
        return code, out, ""
    if ref in ("main", "develop"):
        code, out = git("checkout", ref)
        if code != 0:
            return code, out, ""
        code, out = git("pull", "--ff-only", "origin", ref)
        if code == 0:
            return 0, out, ""
        log(f"pull --ff-only failed for {ref} (diverged?); "
            f"resetting to origin/{ref}")
        code, out = git("reset", "--hard", f"origin/{ref}")
        if code == 0:
            return 0, out, f"followed origin/{ref} by reset (history diverged)"
        return code, out, ""
    code, out = git("checkout", f"refs/tags/{ref}")
    return code, out, ""


# app コンテナ内で実行する DB バックアップ。管理 API と同じ処理を使い、
# 手動のバックアップと区別できる名前に変えて、直近 5 件だけ残す。
_BACKUP_SCRIPT = """
from app.main import _backup_dir, admin_backup
d = _backup_dir()
name = admin_backup()["name"]
(d / name).rename(d / name.replace("usage-", "pre-update-", 1))
for old in sorted(d.glob("pre-update-*.db"))[:-5]:
    old.unlink()
"""


def backup_db(project: str) -> tuple[bool, str]:
    container = service_container(project, "app")
    if not container:
        return False, "app container is not running"
    code, out = run(["docker", "exec", container, "python", "-c",
                     _BACKUP_SCRIPT], timeout=600)
    return code == 0, out


def start_and_check(project: str, names: list[str]) -> tuple[bool, str]:
    code, out = compose(project, "up", "-d", "--no-build", *names)
    if code != 0:
        return False, f"up failed: {out}"
    for name in names:
        if not wait_health(HEALTH_URLS[name]):
            return False, f"health check timed out: {name}"
    return True, "ok"


def build_and_restart(project: str, commit: str,
                      names: list[str]) -> tuple[bool, str]:
    try:
        release = git_release(PROJECT_DIR, commit)
    except (OSError, subprocess.SubprocessError, ValueError) as e:
        return False, f"could not determine git release: {e}"
    code, out = compose(project, "build", *names,
                        env_extra={"GIT_COMMIT": commit[:12], "GIT_RELEASE": release})
    if code != 0:
        return False, f"build failed: {out}"
    return start_and_check(project, names)


def _backup_tag(image_name: str) -> str:
    return f"{image_name.split('@')[0].split(':')[0]}:pre-update"


def keep_images(services: dict[str, dict]) -> tuple[bool, str]:
    """稼働中のイメージに別名を付けて残す。

    Docker の設定によっては、同じ名前で新しくビルドした時点で古い
    イメージが消えるため、ロールバック用に名前を付けておく必要がある。
    """
    for s in services.values():
        code, out = run(["docker", "tag", s["image_id"],
                         _backup_tag(s["image_name"])], timeout=60)
        if code != 0:
            return False, out
    return True, ""


def rollback(project: str, commit: str,
             services: dict[str, dict]) -> tuple[bool, str]:
    """更新前のコミットとイメージに戻して起動し直す。"""
    code, out = git("checkout", commit)
    if code != 0:
        return False, f"checkout failed: {out}"
    for s in services.values():
        code, out = run(["docker", "tag", _backup_tag(s["image_name"]),
                         s["image_name"]], timeout=60)
        if code != 0:
            return False, f"image restore failed: {out}"
    return start_and_check(project, list(services))


def process_request(req: dict, auto: bool = False) -> None:
    global _RUNTIME_ENV
    request_id = str(req.get("request_id", ""))
    ref = str(req.get("ref", ""))
    if not _ALLOWED_REF.match(ref):
        set_status(request_id, "rejected", ref=ref, detail="ref not allowed")
        return
    if DRY_RUN:
        set_status(request_id, "running", ref=ref, detail="dry run")
        time.sleep(1)
        set_status(request_id, "done", ref=ref, detail="dry run",
                   from_version=req.get("current_version"), to_version="dry-run")
        return
    set_status(request_id, "running", ref=ref)
    project = discover_project()
    if not project:
        set_status(request_id, "failed", ref=ref,
                   detail="could not discover compose project from updater container")
        return
    services = running_services(project)
    if "app" not in services:
        set_status(request_id, "failed", ref=ref,
                   detail="app container is not running")
        return
    _RUNTIME_ENV = discover_log_env(project)
    ok_clone, clone_detail = ensure_clone()
    if not ok_clone:
        set_status(request_id, "failed", ref=ref, detail=clone_detail)
        return
    code, prev = git("rev-parse", "HEAD")
    if code != 0:
        set_status(request_id, "failed", ref=ref, detail=f"rev-parse failed: {prev}")
        return
    prev = prev.strip()
    # 手元のソースと稼働中の版は一致するとは限らない（初回取得の直後など）。
    # 稼働中の版が分かるときは、それを更新前のコミットとして扱う
    running = services["app"]["version"]
    if running:
        code, out = git("rev-parse", "--verify", f"{running}^{{commit}}")
        if code == 0:
            prev = out.strip()
    code, out, note = checkout_ref(ref)
    if code != 0:
        set_status(request_id, "failed", ref=ref, detail=f"checkout failed: {out}")
        return
    code, new = git("rev-parse", "HEAD")
    if code != 0:
        set_status(request_id, "failed", ref=ref, detail=f"rev-parse failed: {new}")
        return
    new = new.strip()
    # 途中で落ちても自動更新が同じ版を繰り返さないよう、着手前に記録する
    _remember("attempted", new)
    if is_current(services, new):
        set_status(request_id, "done", ref=ref, detail="already up to date",
                   from_version=prev, to_version=new)
        return
    # 切り替え先の compose に無いサービスは対象から外す（古いタグなど）
    code, out = compose(project, "config", "--services", stdout_only=True)
    if code != 0:
        git("checkout", prev)
        set_status(request_id, "failed", ref=ref, detail=f"config failed: {out}")
        return
    services = {k: v for k, v in services.items() if k in out.split()}
    # 戻すための準備。自動更新では、どちらかに失敗したら更新しない。
    # 手動更新は、壊れた app を直すためのこともあるので続行する
    kept, keep_detail = keep_images(services)
    saved, save_detail = backup_db(project)
    problems = []
    if not kept:
        problems.append(f"could not keep current images: {keep_detail}")
    if not saved:
        problems.append(f"backup failed: {save_detail}")
    if problems:
        log("; ".join(problems))
        if auto:
            git("checkout", prev)
            set_status(request_id, "failed", ref=ref,
                       detail="; ".join(problems),
                       from_version=prev, to_version=prev)
            return
    ok, detail = build_and_restart(project, new, list(services))
    if ok:
        extra = {"detail": note} if note else {}
        set_status(request_id, "done", ref=ref,
                   from_version=prev, to_version=new, **extra)
        return
    if not kept:
        # 前回の更新で残した別名は今の版ではないため、戻し先に使わない
        set_status(request_id, "failed", ref=ref,
                   detail=f"{detail}; cannot roll back: {keep_detail}",
                   from_version=prev, to_version=new)
        return
    log(f"update failed ({detail}); rolling back to {prev}")
    ok2, detail2 = rollback(project, prev, services)
    if ok2:
        set_status(request_id, "rolled_back", ref=ref, detail=detail,
                   from_version=prev, to_version=prev)
    else:
        set_status(request_id, "failed", ref=ref,
                   detail=f"{detail}; rollback failed: {detail2}",
                   from_version=prev, to_version=new)


def check_auto_update() -> None:
    """origin の main を確認し、まだ試していない新しい版なら更新する。"""
    if (read_json(MAINTENANCE_FILE) or {}).get("enabled"):
        return  # メンテナンス中は手作業と競合しないよう何もしない
    project = discover_project()
    services = running_services(project) if project else {}
    if "app" not in services:
        return  # DB の取り込みなどで app を止めている間は触らない
    ok, detail = ensure_clone()
    if not ok:
        log(f"auto update: {detail}")
        return
    code, out = run(_GIT + ["ls-remote", "origin",
                            f"refs/heads/{AUTO_UPDATE_REF}"],
                    env_extra=_git_env, timeout=60, stdout_only=True)
    commit = out.split()[0] if code == 0 and out else ""
    if not commit:
        log(f"auto update: ls-remote failed: {out}")
        return
    if commit in _state_list("attempted"):
        return
    if is_current(services, commit):
        # 記録しておくと、後から手動で別の版へ切り替えても、main が
        # 次に進むまでは自動更新が上書きしない
        _remember("attempted", commit)
        return
    request_id = f"auto-{commit[:12]}-{int(time.time())}"
    try:
        process_request({"request_id": request_id, "ref": AUTO_UPDATE_REF},
                        auto=True)
    except Exception as e:  # 結果を running のまま残さない
        set_status(request_id, "failed", ref=AUTO_UPDATE_REF,
                   detail=f"updater error: {e}")


def main() -> int:
    log(f"updater started (dry_run={DRY_RUN}, project_dir={PROJECT_DIR}, "
        f"auto_update={AUTO_UPDATE_INTERVAL_SEC if AUTO_UPDATE else 'off'})")
    ok_clone, clone_detail = ensure_clone()
    if not ok_clone:
        log(f"initial clone skipped/failed: {clone_detail} "
            "(will retry on update request)")
    # 自動更新の途中で updater が止まっていた場合、結果を実行中のまま残さない
    # （手動のリクエストはファイルが残っているので、この後やり直される）
    last = read_json(STATUS_FILE) or {}
    if last.get("state") == "running" and \
            str(last.get("request_id", "")).startswith("auto-"):
        set_status(last["request_id"], "failed", ref=last.get("ref"),
                   detail="interrupted by updater restart")
    next_auto_check = 0.0
    while True:
        try:
            req = read_json(REQUEST_FILE)
            if req:
                request_id = str(req.get("request_id", ""))
                if request_id and request_id in processed_ids():
                    archive_request(request_id)
                elif not request_id:
                    archive_request("invalid")
                elif time.time() - float(req.get("requested_at", 0)) > REQUEST_TTL_SEC:
                    set_status(request_id, "expired", ref=req.get("ref"))
                    mark_processed(request_id)
                    archive_request(request_id)
                else:
                    try:
                        process_request(req)
                    except Exception as e:  # 想定外でも監視ループは止めない
                        set_status(request_id, "failed", detail=f"updater error: {e}")
                    mark_processed(request_id)
                    archive_request(request_id)
            elif AUTO_UPDATE and not DRY_RUN and time.monotonic() >= next_auto_check:
                next_auto_check = time.monotonic() + AUTO_UPDATE_INTERVAL_SEC
                check_auto_update()
        except Exception as e:
            log(f"loop error: {e}")
        time.sleep(POLL_INTERVAL_SEC)


if __name__ == "__main__":
    sys.exit(main())
