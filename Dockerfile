FROM node:22-alpine
WORKDIR /app
COPY . .
RUN mkdir -p data && chown -R node:node data
USER node
ENV NODE_ENV=production HOST=0.0.0.0 PORT=4000
EXPOSE 4000
CMD ["node", "src/server.js"]
