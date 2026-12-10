FROM node:20-alpine

WORKDIR /app

ENV NODE_ENV=production \
    PORT=80 \
    RECORD_DIR=/app/record

COPY package.json ./
RUN npm install --omit=dev && npm cache clean --force

COPY index.js ./
COPY static ./static

RUN mkdir -p /app/record

EXPOSE 80
VOLUME ["/app/record"]

CMD ["node", "index.js"]
