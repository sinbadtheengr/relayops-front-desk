# Container image for hosting (Cloud Run or any container host).
FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY config ./config
# SQLite lives here. On Cloud Run the disk is wiped on restart, which is fine for a demo.
RUN mkdir -p data && chown node:node data
USER node
EXPOSE 8080
CMD ["node", "dist/index.js"]
