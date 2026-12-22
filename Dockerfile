FROM node:24-bookworm AS build
WORKDIR /app
COPY . .
RUN npm ci --no-fund --no-audit && npm prune --omit=dev --ignore-scripts

FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production PUBKY_SWAP_DOCKER=1
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
USER node
EXPOSE 3132
ENTRYPOINT ["node","dist/server/index.js"]
