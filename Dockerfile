FROM golang:1.27-alpine AS build

WORKDIR /src

COPY go.mod ./
COPY main.go ./
COPY static ./static

RUN CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o /out/recorder.exe . \
 && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o /out/recorder .

FROM node:20-alpine

WORKDIR /app

ENV NODE_ENV=production \
    PORT=80 \
    RECORD_DIR=/app/record

COPY package.json ./
RUN npm install --omit=dev && npm cache clean --force

COPY index.js ./
COPY static ./static
COPY --from=build /out/recorder.exe ./static/recorder.exe
COPY --from=build /out/recorder ./static/recorder

RUN mkdir -p /app/record

EXPOSE 80
VOLUME ["/app/record"]

CMD ["node", "index.js"]
