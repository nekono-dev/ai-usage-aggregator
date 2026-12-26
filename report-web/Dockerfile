FROM node:24-alpine
WORKDIR /app
COPY package.json server.mjs render.mjs realtime.mjs custom.mjs scrub.mjs trend.mjs fetch.mjs ./
COPY public ./public
USER node
ENV PORT=8080
# ビルド対象の git コミット。updater が稼働中の版を知るために読む
ARG GIT_COMMIT=unknown
ENV APP_VERSION=${GIT_COMMIT}
EXPOSE 8080
CMD ["node", "server.mjs"]
