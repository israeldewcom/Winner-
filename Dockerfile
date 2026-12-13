# Build from the folder that contains both projects:
#   docker build -f nairapay-backend/Dockerfile -t nairapay .
FROM node:22-alpine
WORKDIR /app/nairapay-backend
COPY nairapay-backend/package.json ./
COPY nairapay-backend/src ./src
COPY nairapay-backend/scripts ./scripts
COPY nairapay-frontend /app/nairapay-frontend
RUN mkdir data backups && chown node:node data backups
USER node
ENV NODE_ENV=production HOST=0.0.0.0 PORT=4000
EXPOSE 4000
HEALTHCHECK --interval=30s CMD wget -qO- http://127.0.0.1:4000/api/health || exit 1
CMD ["node", "src/server.js"]
