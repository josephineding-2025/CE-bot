# Runs the v2 app: booking pages, kiosk, dashboard and the Telegram bot, in one process.
# Mount a persistent volume at /app/data. The SQLite database lives there.
FROM node:24-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY public ./public
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 DB_PATH=/app/data/v2.db
EXPOSE 3000
CMD ["node", "--disable-warning=ExperimentalWarning", "src/v2.ts"]
