Запуск через compose (порт 80 + папка record пробрасывается на хост):
docker compose up -d --build
Или без compose:
docker build -t record-server .
docker run -d --name record-server -p 80:80 -v "${PWD}/record:/app/record" record-server