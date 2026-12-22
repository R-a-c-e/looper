# Stage 1: build the Vite app from source
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

# Stage 2: tiny Node server that serves the build and stores the project in /data
FROM node:22-alpine
WORKDIR /app
COPY --from=build /app/dist ./dist
COPY server ./server
ENV PORT=8095 DATA_DIR=/data NODE_ENV=production
EXPOSE 8095
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:8095/healthz || exit 1
CMD ["node", "server/server.mjs"]
