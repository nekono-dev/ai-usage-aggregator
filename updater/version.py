"""レポートに表示するビルド対象コミットの版を求める。"""
from datetime import datetime, timedelta, timezone
from pathlib import Path
import subprocess

JST = timezone(timedelta(hours=9))


def git_release(repo: Path, commit: str = "HEAD") -> str:
    timestamps = subprocess.check_output(
        ["git", "-c", f"safe.directory={repo}", "-C", str(repo),
         "log", "--first-parent", "--format=%ct", commit, "--"],
        text=True, timeout=30,
    ).splitlines()
    dates = [datetime.fromtimestamp(int(stamp), JST).date() for stamp in timestamps]
    if not dates:
        raise ValueError("no commit found")
    day = dates[0]
    return f"{day:%Y.%m.%d}_r{dates.count(day):02d}"


if __name__ == "__main__":
    print(git_release(Path.cwd()))
