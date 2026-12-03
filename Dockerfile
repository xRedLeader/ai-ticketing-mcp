FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:24-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY migrations ./migrations
COPY examples/upload-ticket-evidence.mjs ./examples/upload-ticket-evidence.mjs
COPY deploy/shared-edge/check-client.mjs ./deploy/shared-edge/check-client.mjs
RUN mkdir -p /app/.local/token-profiles && chown -R node:node /app/.local
USER node
EXPOSE 3000
ENTRYPOINT ["node","dist/cli.js"]
CMD ["serve"]
