FROM node:20-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json* ./
COPY shared/package.json ./shared/
COPY parser/package.json ./parser/
COPY embedding-service/package.json ./embedding-service/
COPY vector-service/package.json ./vector-service/
COPY ai-service/package.json ./ai-service/
COPY backend/package.json ./backend/
COPY workers/package.json ./workers/
COPY preview-service/package.json ./preview-service/
COPY frontend/package.json ./frontend/
RUN npm install

FROM node:20-alpine AS build
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
# Empty VITE_API_URL => same-origin /api (Admin UI served from this API when Netlify is paused)
RUN npm run build -w shared \
 && npm run build -w parser \
 && npm run build -w embedding-service \
 && npm run build -w vector-service \
 && npm run build -w ai-service \
 && npm run build -w backend \
 && VITE_API_URL= npm run build -w frontend

FROM node:20-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app /app
EXPOSE 4000
CMD ["node", "backend/dist/index.js"]
