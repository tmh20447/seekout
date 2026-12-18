FROM node:22-alpine
ENV NODE_ENV=production PORT=8790 DATA_DIR=/data
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY server ./server
COPY public ./public
RUN mkdir -p /data && chmod 777 /data
# Unraid runs it as 99:100 (--user in the template) so files in appdata stay nobody:users
VOLUME /data
EXPOSE 8790
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD wget -qO- http://127.0.0.1:8790/api/health >/dev/null || exit 1
CMD ["node", "server/index.js"]
