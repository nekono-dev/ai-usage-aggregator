FROM python:3.13-slim

ARG APP_UID=10001
ARG APP_GID=10001

# 名前付きボリュームの初期所有者を、実行ユーザーに合わせる。
RUN test "$APP_UID" -gt 0 && test "$APP_GID" -gt 0 \
    && install -d -m 0750 -o "$APP_UID" -g "$APP_GID" /data \
    && install -d -m 0750 -o "$APP_UID" -g "$APP_GID" /control

WORKDIR /app

RUN pip install --no-cache-dir fastapi uvicorn

COPY app/ ./app/

# ビルド対象の git コミット。アプリの /v1/admin/status が version として返す。
# コミットごとに変わるので、依存の取得をやり直さないよう後ろに置く
ARG GIT_COMMIT=unknown
ENV APP_VERSION=${GIT_COMMIT}

USER ${APP_UID}:${APP_GID}

EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/healthz', timeout=3)"

CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]
