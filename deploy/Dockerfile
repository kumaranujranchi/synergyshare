FROM node:20-alpine
WORKDIR /app

# Install only production server dependencies (ws)
COPY package.json ./
RUN npm install --omit=dev --omit=optional

COPY server/ ./server/
COPY viewer/ ./viewer/
COPY landing/ ./landing/
COPY host/features/config.js ./host/features/config.js

ENV PORT=8080
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s \
  CMD wget -qO- http://127.0.0.1:8080/healthz || exit 1

CMD ["node", "server/server.js"]
