# Gyrocade for LeoCloud. Build from the repo root:
#   docker buildx build --platform linux/amd64 -t ghcr.io/<github-user>/gyrocade:<tag> --push .
FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production PORT=8080
COPY src/package.json src/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src/server ./server
COPY src/public ./public
USER node
EXPOSE 8080
# PUBLIC_URL (set in leocloud/gyrocade.yaml) switches the server to plain HTTP: TLS ends at the cluster edge.
CMD ["node", "server/index.js"]
