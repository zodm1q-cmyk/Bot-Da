FROM --platform=linux/amd64 node:22-bookworm-slim

ENV NODE_ENV=production \
    PORT=8080 \
    MEDIA_WORK_DIR=/tmp/telegram-media-jobs \
    YTDLP_NO_UPDATE=1

RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg python3 python3-pip ca-certificates curl \
    && pip3 install --break-system-packages --no-cache-dir yt-dlp yt-dlp-ejs \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY media/package.json ./package.json
RUN npm install --omit=dev --no-audit --no-fund
COPY media/server.mjs ./server.mjs

RUN mkdir -p /tmp/telegram-media-jobs \
    && chown -R node:node /app /tmp/telegram-media-jobs

USER node
EXPOSE 8080
CMD ["node", "server.mjs"]
