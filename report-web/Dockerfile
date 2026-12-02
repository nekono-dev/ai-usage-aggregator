FROM node:24-alpine
WORKDIR /app
COPY package.json server.mjs render.mjs fetch.mjs ./
USER node
ENV PORT=8080
EXPOSE 8080
CMD ["node", "server.mjs"]
