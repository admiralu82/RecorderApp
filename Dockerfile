FROM golang:1.27-alpine AS build

WORKDIR /src

COPY go.mod ./
COPY main.go ./
COPY static ./static

RUN CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o /out/recorder.exe . \
 && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o /out/recorder .

FROM alpine:3.20

WORKDIR /app

COPY --from=build /out/recorder.exe ./static/recorder.exe
COPY --from=build /out/recorder ./static/recorder

EXPOSE 8080

ENTRYPOINT ["/app/static/recorder"]
