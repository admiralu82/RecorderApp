'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');

const PORT = Number(process.env.PORT || 80);
const FALLBACK_PORT = Number(process.env.FALLBACK_PORT || 8000);
const HOST = process.env.HOST || '0.0.0.0';
const RECORD_DIR = path.resolve(__dirname, process.env.RECORD_DIR || 'record');
const STATIC_DIR = path.resolve(__dirname, process.env.STATIC_DIR || 'static');
const MAX_BYTES = Number(process.env.MAX_BYTES || 4 * 1024 * 1024 * 1024);

const CORS_HEADERS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '600',
};

function sendJson(res, status, data) {
    const body = JSON.stringify(data);
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        ...CORS_HEADERS,
    });
    res.end(body);
}

function sendText(res, status, text) {
    const body = Buffer.from(text, 'utf8');
    res.writeHead(status, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Length': body.length,
    });
    res.end(body);
}

function sanitizeFileBase(value, fallback) {
    const cleaned = String(value || '')
        .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-')
        .replace(/\s+/g, '-')
        .replace(/-+/g, '-')
        .replace(/^[-.]+/, '')
        .replace(/[-.\s]+$/, '')
        .slice(0, 80);
    return cleaned || fallback;
}

function timestampFromIso(iso) {
    const parsed = iso ? new Date(iso) : new Date();
    const date = Number.isNaN(parsed.getTime()) ? new Date() : parsed;
    const pad = (n) => String(n).padStart(2, '0');
    return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
        `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

async function reserveName(dir, base, ext) {
    for (let index = 1; index <= 9999; index += 1) {
        const name = index === 1 ? `${base}${ext}` : `${base}-${index}${ext}`;
        try {
            await fsp.access(path.join(dir, name));
        } catch {
            return name;
        }
    }
    throw new Error('не удалось подобрать свободное имя файла');
}

function tooLargeError() {
    return Object.assign(new Error('файл слишком большой'), { statusCode: 413 });
}

function receiveBody(req, targetPath) {
    return new Promise((resolve, reject) => {
        const out = fs.createWriteStream(targetPath);
        let size = 0;
        let settled = false;
        let finished = false;

        const fail = (err) => {
            if (settled) return;
            settled = true;
            req.unpipe(out);
            // Дожидаемся закрытия файлового дескриптора, чтобы вызывающий код
            // мог безопасно удалить/переименовать файл (особенно на Windows).
            if (out.closed) {
                reject(err);
                return;
            }
            out.once('close', () => reject(err));
            out.destroy();
        };

        req.on('data', (chunk) => {
            size += chunk.length;
            if (size > MAX_BYTES) {
                fail(tooLargeError());
            }
        });
        req.on('aborted', () =>
            fail(Object.assign(new Error('клиент прервал передачу'), { statusCode: 400 })));
        req.on('close', () => {
            if (!req.complete) {
                fail(Object.assign(new Error('клиент прервал передачу'), { statusCode: 400 }));
            }
        });
        req.on('error', fail);
        out.on('error', fail);
        out.on('finish', () => {
            finished = true;
        });
        out.on('close', () => {
            if (settled) return;
            settled = true;
            if (finished) {
                resolve(size);
            } else {
                reject(new Error('поток записи закрыт до завершения'));
            }
        });
        req.pipe(out);
    });
}

async function handleUpload(req, res, url) {
    // Размер известен заранее — отказываем до приёма тела, чтобы не гонять мегабайты впустую.
    const declaredLength = Number(req.headers['content-length']);
    if (Number.isFinite(declaredLength) && declaredLength > MAX_BYTES) {
        res.setHeader('Connection', 'close');
        throw tooLargeError();
    }

    const workplace = url.searchParams.get('workplace') || '';
    const recordedAt = url.searchParams.get('recordedAt') || '';
    const durationMs = Number(url.searchParams.get('durationMs') || 0);
    const originalName = url.searchParams.get('fileName') || '';
    const ext = sanitizeFileBase(path.extname(originalName).replace(/^\./, ''), 'webm').toLowerCase();

    const base = [
        sanitizeFileBase(workplace, 'workplace'),
        timestampFromIso(recordedAt),
    ].join('_');

    const fileName = await reserveName(RECORD_DIR, base, '.' + ext);
    const fullPath = path.join(RECORD_DIR, fileName);
    const tmpPath = fullPath + '.part';

    let size;
    try {
        size = await receiveBody(req, tmpPath);
        if (size === 0) {
            throw Object.assign(new Error('пустое тело запроса'), { statusCode: 400 });
        }
        await fsp.rename(tmpPath, fullPath);
    } catch (err) {
        await fsp.rm(tmpPath, { force: true });
        throw err;
    }

    console.log(
        `[${new Date().toISOString()}] saved ${fileName} (${size} b) ` +
        `workplace="${workplace}" recordedAt="${recordedAt}" durationMs=${durationMs}`
    );

    sendJson(res, 201, {
        ok: true,
        fileName,
        size,
        path: path.join(path.basename(RECORD_DIR), fileName),
        workplace,
        recordedAt: recordedAt || null,
        durationMs: Number.isFinite(durationMs) ? durationMs : 0,
    });
}

async function listRecordings() {
    const entries = await fsp.readdir(RECORD_DIR, { withFileTypes: true });
    const files = [];
    for (const entry of entries) {
        if (!entry.isFile() || entry.name.endsWith('.part')) continue;
        const stat = await fsp.stat(path.join(RECORD_DIR, entry.name));
        files.push({ fileName: entry.name, size: stat.size, modifiedAt: stat.mtime.toISOString() });
    }
    files.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
    return files;
}

/* ------------------------- Статика (/static) ------------------------ */

const MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.webmanifest': 'application/manifest+json; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.ico': 'image/x-icon',
    '.webm': 'video/webm',
    '.mp4': 'video/mp4',
    '.wasm': 'application/wasm',
};

function resolveStaticPath(pathname) {
    let relative;
    try {
        relative = decodeURIComponent(pathname);
    } catch {
        return null;
    }
    if (relative.includes('\0')) return null;
    if (relative.endsWith('/')) relative += 'index.html';

    const fullPath = path.resolve(STATIC_DIR, '.' + relative);
    if (fullPath !== STATIC_DIR && !fullPath.startsWith(STATIC_DIR + path.sep)) {
        return null;
    }
    return fullPath;
}

async function serveStatic(req, res, pathname) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return false;

    const fullPath = resolveStaticPath(pathname);
    if (!fullPath) {
        sendText(res, 403, 'Запрещено');
        return true;
    }

    let filePath = fullPath;
    let stat;
    try {
        stat = await fsp.stat(filePath);
        if (stat.isDirectory()) {
            filePath = path.join(fullPath, 'index.html');
            stat = await fsp.stat(filePath);
        }
        if (!stat.isFile()) return false;
    } catch {
        return false;
    }

    const contentType = MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
    const headers = {
        'Content-Type': contentType,
        'Content-Length': stat.size,
        'Cache-Control': 'no-cache',
    };
    if (path.basename(filePath) === 'sw.js') {
        headers['Service-Worker-Allowed'] = '/';
    }
    res.writeHead(200, headers);

    if (req.method === 'HEAD') {
        res.end();
        return true;
    }

    await new Promise((resolve, reject) => {
        const stream = fs.createReadStream(filePath);
        const cleanup = () => {
            stream.removeListener('error', onError);
            stream.removeListener('end', onEnd);
            res.removeListener('close', onClose);
        };
        const onError = (err) => {
            cleanup();
            stream.destroy();
            reject(err);
        };
        const onEnd = () => {
            cleanup();
            resolve();
        };
        const onClose = () => {
            cleanup();
            stream.destroy();
            resolve();
        };
        stream.on('error', onError);
        stream.on('end', onEnd);
        res.on('close', onClose);
        stream.pipe(res);
    });
    return true;
}

async function handleRequest(req, res) {
    // клиент может оборвать соединение — не даём этому уронить процесс
    res.on('error', () => { });
    req.on('error', () => { });

    let url;
    try {
        url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    } catch {
        sendJson(res, 400, { ok: false, error: 'некорректный URL' });
        return;
    }

    if (req.method === 'OPTIONS') {
        res.writeHead(204, CORS_HEADERS);
        res.end();
        return;
    }

    if (!url.pathname.startsWith('/api/')) {
        try {
            if (await serveStatic(req, res, url.pathname)) return;
            sendText(res, 404, 'Не найдено');
        } catch (err) {
            console.error(`[${new Date().toISOString()}] static error ${url.pathname}:`, err.message);
            if (!res.headersSent) sendText(res, 500, 'Внутренняя ошибка');
            else res.destroy();
        }
        return;
    }

    try {
        if (url.pathname === '/api/health' && req.method === 'GET') {
            sendJson(res, 200, { ok: true, recordDir: RECORD_DIR });
            return;
        }
        if (url.pathname === '/api/time' && req.method === 'GET') {
            // Клиент сравнивает это время со своими часами и запоминает разницу.
            sendJson(res, 200, { ok: true, now: Date.now(), iso: new Date().toISOString() });
            return;
        }
        if (url.pathname === '/api/recordings' && req.method === 'GET') {
            sendJson(res, 200, { ok: true, files: await listRecordings() });
            return;
        }
        if (url.pathname === '/api/recordings' && req.method === 'POST') {
            await handleUpload(req, res, url);
            return;
        }
        sendJson(res, 404, { ok: false, error: `не найдено: ${req.method} ${url.pathname}` });
    } catch (err) {
        const status = err.statusCode || 500;
        console.error(`[${new Date().toISOString()}] error ${req.method} ${url.pathname}:`, err.message);
        if (!res.headersSent) {
            sendJson(res, status, { ok: false, error: err.message || 'внутренняя ошибка' });
        } else {
            res.destroy();
        }
    }
}

function listen(port, host) {
    return new Promise((resolve, reject) => {
        const server = http.createServer(handleRequest);
        const onError = (err) => {
            server.removeListener('listening', onListening);
            server.close(() => reject(err));
        };
        const onListening = () => {
            server.removeListener('error', onError);
            resolve(server);
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, host);
    });
}

async function listenWithFallback(port, host, tlsOptions, fallbackPort, label) {
    try {
        return { server: await listen(port, host), port };
    } catch (err) {
        if (err.code !== 'EACCES' && err.code !== 'EADDRINUSE') throw err;
        console.warn(`${label}: порт ${port} недоступен (${err.code}), пробую ${fallbackPort}`);
        return { server: await listen(fallbackPort, host), port: fallbackPort };
    }
}

async function main() {
    await fsp.mkdir(RECORD_DIR, { recursive: true });

    const httpResult = await listenWithFallback(PORT, HOST, null, FALLBACK_PORT, 'HTTP');
    const httpPort = httpResult.port;
    const server = httpResult.server;

    const portSuffix = (value, standard) => (value === standard ? '' : ':' + value);
    console.log(`record-server слушает http://localhost${portSuffix(httpPort, 80)}/`);
    console.log(`каталог сохранения: ${RECORD_DIR}`);
    console.log(`статика на /: ${STATIC_DIR}`);
    console.log('API: POST /api/recordings?workplace=<имя>&recordedAt=<iso>&durationMs=<мс>&fileName=<имя> (тело — файл)');
    console.log('     GET  /api/recordings — список сохранённых файлов');
    console.log('     GET  /api/health     — проверка доступности');
    console.log('     GET  /api/time       — текущее время сервера (для синхронизации часов)');

    const shutdown = () => {
        server.close(() => {
            process.exit(0);
        });
        setTimeout(() => process.exit(0), 1500).unref();
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
}

main().catch((err) => {
    console.error('не удалось запустить сервер:', err);
    process.exit(1);
});
