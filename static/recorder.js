'use strict';

/* ------------------------------- DOM ------------------------------- */

const workplaceInput = document.getElementById('workplaceInput');
const serverInput = document.getElementById('serverInput');
const camSel = document.getElementById('camSel');
const micSel = document.getElementById('micSel');
const codecSel = document.getElementById('codecSel');
const resSel = document.getElementById('resSel');
const fpsSel = document.getElementById('fpsSel');
const dateCheck = document.getElementById('dateCheck');
const serverTimeCheck = document.getElementById('serverTimeCheck');
const serverTimeLabel = document.getElementById('serverTimeLabel');
const serverTimeState = document.getElementById('serverTimeState');
const timeOverlay = document.getElementById('timeOverlay');
const stageEl = document.getElementById('stage');
const folderNameEl = document.getElementById('folderName');
const folderBtn = document.getElementById('folderBtn');
const preview = document.getElementById('preview');
const recFlag = document.getElementById('recFlag');
const timerEl = document.getElementById('timer');
const sizeEl = document.getElementById('size');
const startBtn = document.getElementById('startBtn');
const stopBtn = document.getElementById('stopBtn');
const statusEl = document.getElementById('status');
const recordsEl = document.getElementById('records');
const recordsEmptyEl = document.getElementById('recordsEmpty');

/* ----------------------------- Constants ---------------------------- */

const DB_NAME = 'camera-recorder';
const DB_VERSION = 1;
const STORE_SETTINGS = 'settings';
const STORE_RECORDS = 'recordings';

const LS_WORKPLACE = 'recorder.workplace';
const LS_SERVER_URL = 'recorder.serverUrl';
const LS_ADD_DATE = 'recorder.addDate';
const LS_SERVER_TIME = 'recorder.serverTime';
const LS_FPS = 'recorder.fps';
const LS_RESOLUTION = 'recorder.resolution';
const LS_CODEC = 'recorder.codec';
const DEFAULT_SERVER_URL = window.location.origin;
const WORKPLACE_MAX = 50;

const API_PATH = '/api/recordings';
const TIME_API_PATH = '/api/time';
const UPLOAD_TIMEOUT_MS = 300_000;
const SERVER_TIME_TIMEOUT_MS = 8_000;

const DEFAULT_FPS = 5;

const VIDEO_BITRATE = 3_000_000;
const AUDIO_BITRATE = 128_000;
const TIMESLICE_MS = 1000;

// Порядок в списке — приоритет: первый поддерживаемый вариант и используется.
// Для AV1 нет «пустого» фолбэка video/webm, чтобы браузер не подсунул VP8
// вместо выбранного кодека: если AV1 не поддержан, опция просто отключается.
const CODEC_CANDIDATES = {
    vp8: ['video/webm;codecs=vp8,opus', 'video/webm;codecs=vp8', 'video/webm'],
    vp9: ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp9', 'video/webm'],
    av1: [
        'video/webm;codecs=av01.0.05M.08,opus',
        'video/webm;codecs=av1,opus',
        'video/webm;codecs=av1',
    ],
};

const STATUS_LABELS = {
    saved: 'Сохранён',
    sending: 'Отправка…',
    sent: 'Отправлено',
    error: 'Ошибка отправки',
};

/* ------------------------------ State ------------------------------ */

const state = {
    workplace: '',
    serverUrl: DEFAULT_SERVER_URL,
    dirHandle: null,
    records: [],
    camId: null,
    micId: null,
    labels: new Map(),
    previewStream: null,
    previewToken: 0,
    deviceRefreshId: null,
    micStream: null,
    recorder: null,
    fileHandle: null,
    writable: null,
    writeQueue: Promise.resolve(),
    writeError: null,
    bytes: 0,
    startedAt: 0,
    timerId: null,
    stopping: false,
    recordingMeta: null,
    serverTimeOffsetMs: null,
    serverSyncPending: false,
    serverSyncToken: 0,
    serverSyncErrorTimer: null,
    canvasCapture: null,
};

/* ------------------------------ Utils ------------------------------ */

function setStatus(text, kind = 'info') {
    statusEl.textContent = text;
    statusEl.dataset.kind = kind;
}

// Фоновые операции (отправка, синхронизация времени) не должны перетирать
// статус активной записи.
function setStatusIfIdle(text, kind = 'info') {
    if (state.recorder) return;
    setStatus(text, kind);
}

function describeError(err) {
    if (!err) return 'неизвестная ошибка';
    const known = {
        NotAllowedError: 'доступ запрещён',
        NotFoundError: 'устройство или файл не найдены',
        NotReadableError: 'устройство занято другим приложением',
        OverconstrainedError: 'устройство не поддерживает запрошенные параметры',
        SecurityError: 'нет прав (нужен http://localhost или https://)',
        QuotaExceededError: 'закончилось место на диске',
        AbortError: 'действие отменено',
        TypeError: 'не удалось подключиться к серверу',
    };
    const reason = known[err.name];
    return reason ? `${reason} (${err.name})` : (err.message || String(err));
}

function formatDuration(ms) {
    const total = Math.floor(Math.max(0, ms) / 1000);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return h ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function formatSize(bytes) {
    if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} КБ`;
    return `${(bytes / 1024 / 1024).toFixed(1)} МБ`;
}

function formatDateTime(iso) {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '—';
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(date.getDate())}.${pad(date.getMonth() + 1)}.${date.getFullYear()} ` +
        `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function formatOverlayTimestamp(date) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(date.getDate())}.${pad(date.getMonth() + 1)}.${date.getFullYear()} ` +
        `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

// Время для надписи на видео: время компьютера плюс разница с сервером
// (если включён checkbox «Время сервера» и синхронизация прошла успешно).
function currentDisplayDate() {
    const offset = serverTimeCheck.checked && Number.isFinite(state.serverTimeOffsetMs)
        ? state.serverTimeOffsetMs
        : 0;
    return new Date(Date.now() + offset);
}

function timestampSuffix(date) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
        `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function sanitizeForFileName(value) {
    return String(value)
        .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-')
        .replace(/\s+/g, '-')
        .replace(/-+/g, '-')
        .replace(/^[-.]+/, '')
        .replace(/[-.\s]+$/, '')
        .slice(0, WORKPLACE_MAX);
}

function fileNamePrefix() {
    return sanitizeForFileName(state.workplace) || 'workplace';
}

function makeFileName() {
    return `${fileNamePrefix()}_${timestampSuffix(new Date())}`;
}

function resolveMime(codec, hasAudio) {
    const candidates = CODEC_CANDIDATES[codec];
    if (!candidates) return null;
    const list = hasAudio
        ? candidates
        : candidates.map((type) => type.replace(',opus', ''));
    return list.find((type) => MediaRecorder.isTypeSupported(type)) || null;
}

// Расширение файла определяем по контейнеру, а не жёстко: кодек может
// писаться и в WebM, и в MP4 (если браузер отдаст такой вариант).
function extensionForMime(mimeType) {
    const base = String(mimeType || '').toLowerCase();
    if (base.startsWith('video/mp4')) return '.mp4';
    if (base.startsWith('video/x-matroska')) return '.mkv';
    return '.webm';
}

function selectedFps() {
    const value = Number(fpsSel.value);
    return Number.isFinite(value) && value > 0 ? value : DEFAULT_FPS;
}

function selectedResolution() {
    const [w, h] = resSel.value.split('x').map(Number);
    // Чётные размеры нужны кодекам VP8/VP9/AV1.
    return { width: w & ~1, height: h & ~1 };
}

function resolutionConstraints() {
    const { width, height } = selectedResolution();
    return {
        width: { ideal: width },
        height: { ideal: height },
        frameRate: { ideal: selectedFps() },
    };
}

function updateStageAspect() {
    const { width, height } = selectedResolution();
    stageEl.style.aspectRatio = `${width} / ${height}`;
}

/* ---------------------------- IndexedDB ---------------------------- */

let dbPromise = null;

function openDb() {
    if (!dbPromise) {
        dbPromise = new Promise((resolve, reject) => {
            const request = indexedDB.open(DB_NAME, DB_VERSION);
            request.onupgradeneeded = () => {
                const db = request.result;
                if (!db.objectStoreNames.contains(STORE_SETTINGS)) {
                    db.createObjectStore(STORE_SETTINGS, { keyPath: 'key' });
                }
                if (!db.objectStoreNames.contains(STORE_RECORDS)) {
                    const store = db.createObjectStore(STORE_RECORDS, { keyPath: 'id' });
                    store.createIndex('createdAt', 'createdAt');
                }
            };
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
    }
    return dbPromise;
}

async function idbGet(storeName, key) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
        const request = db.transaction(storeName, 'readonly').objectStore(storeName).get(key);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

async function idbPut(storeName, value) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        tx.objectStore(storeName).put(value);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
    });
}

async function idbGetAll(storeName) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
        const request = db.transaction(storeName, 'readonly').objectStore(storeName).getAll();
        request.onsuccess = () => resolve(request.result || []);
        request.onerror = () => reject(request.error);
    });
}

async function idbDelete(storeName, key) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        tx.objectStore(storeName).delete(key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
    });
}

async function saveRecord(record) {
    try {
        await idbPut(STORE_RECORDS, record);
    } catch (err) {
        setStatus('Не удалось сохранить запись в список: ' + describeError(err), 'error');
    }
}

async function loadRecords() {
    try {
        const records = await idbGetAll(STORE_RECORDS);
        state.records = records
            .map((record) => (record.status === 'sending'
                ? { ...record, status: 'error', error: 'отправка была прервана' }
                : record))
            .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    } catch (err) {
        state.records = [];
        setStatus('Не удалось прочитать список записей: ' + describeError(err), 'error');
    }
}

/* ---------------------------- Devices ------------------------------ */

function rememberLabel(device, kind, index) {
    const label = device.label || `${kind === 'video' ? 'Камера' : 'Микрофон'} ${index + 1}`;
    if (device.label) state.labels.set(device.deviceId, label);
    return label;
}

function fillDeviceSelect(select, devices, kind) {
    const selectedId = kind === 'video' ? state.camId : state.micId;
    select.innerHTML = '';

    devices.forEach((device, index) => {
        select.add(new Option(rememberLabel(device, kind, index), device.deviceId));
    });

    if (kind === 'audio') {
        select.add(new Option('Без микрофона (только видео)', ''));
    }

    // devicechange приходит и во время работы с уже открытой камерой, а список
    // устройств в этот момент может на мгновение «пропустить» текущую камеру.
    // Если выбранная камера прямо сейчас отдаёт кадры — оставляем её в списке.
    const liveId = kind === 'video' ? currentVideoDeviceId() : null;
    const stillLive = Boolean(selectedId) && liveId === selectedId;
    if (stillLive && ![...select.options].some((option) => option.value === selectedId)) {
        select.add(new Option(state.labels.get(selectedId) || 'Текущая камера', selectedId));
    }

    if (!devices.length && !stillLive) {
        select.add(new Option(kind === 'video' ? 'Камера не найдена' : 'Микрофон не найден', ''));
    }

    // Пустая строка для микрофона — это осознанный выбор «Без микрофона»,
    // поэтому проверяем не truthy, а наличие опции с таким значением.
    const hasSelected = selectedId !== null && selectedId !== undefined &&
        [...select.options].some((option) => option.value === selectedId);
    if (hasSelected) {
        select.value = selectedId;
    } else if (devices.length) {
        select.selectedIndex = 0;
    }

    if (kind === 'video') state.camId = select.value || null;
    else state.micId = select.value;
}

async function refreshDevices() {
    let devices;
    try {
        devices = await navigator.mediaDevices.enumerateDevices();
    } catch (err) {
        setStatus('Не удалось получить список устройств: ' + describeError(err), 'error');
        return;
    }

    const previewedCam = currentVideoDeviceId();
    fillDeviceSelect(camSel, devices.filter((d) => d.kind === 'videoinput'), 'video');
    fillDeviceSelect(micSel, devices.filter((d) => d.kind === 'audioinput'), 'audio');

    if (!state.recorder && state.camId && state.camId !== previewedCam) {
        await startPreview();
    }
}

function scheduleDeviceRefresh() {
    clearTimeout(state.deviceRefreshId);
    state.deviceRefreshId = setTimeout(() => {
        void refreshDevices();
    }, 150);
}

function currentVideoDeviceId() {
    const track = state.previewStream?.getVideoTracks()[0];
    if (!track || track.readyState !== 'live') return null;
    return track.getSettings().deviceId || null;
}

function closePreview() {
    if (state.previewStream) {
        state.previewStream.getTracks().forEach((track) => track.stop());
        state.previewStream = null;
    }
    preview.srcObject = null;
}

function onCameraLost() {
    if (state.recorder) stopRecording();
    closePreview();
    startBtn.disabled = true;
    setStatus('Камера отключилась — ищу доступную камеру…', 'warn');
    void refreshDevices();
}

async function startPreview() {
    const token = ++state.previewToken;
    closePreview();

    if (!state.camId) {
        startBtn.disabled = true;
        return;
    }

    try {
        const stream = await navigator.mediaDevices.getUserMedia({
            video: { deviceId: { exact: state.camId }, ...resolutionConstraints() },
            audio: false,
        });
        if (token !== state.previewToken) {
            stream.getTracks().forEach((track) => track.stop());
            return;
        }
        state.previewStream = stream;
        const track = stream.getVideoTracks()[0];
        track.addEventListener('ended', onCameraLost);
        preview.srcObject = stream;
        preview.play().catch(() => { });
        startBtn.disabled = Boolean(state.recorder);

        const settings = track.getSettings();
        const target = selectedResolution();
        if (settings.width && settings.height &&
            (settings.width !== target.width || settings.height !== target.height)) {
            setStatus(`Камера отдаёт ${settings.width}×${settings.height}. ` +
                `Запись будет масштабирована до ${target.width}×${target.height}.`, 'warn');
        }
    } catch (err) {
        if (token !== state.previewToken) return;
        startBtn.disabled = true;
        setStatus('Не удалось открыть камеру: ' + describeError(err), 'error');
    }
}

function releaseMic() {
    if (state.micStream) {
        state.micStream.getTracks().forEach((track) => track.stop());
        state.micStream = null;
    }
}

async function requestPermissions() {
    const attempts = [
        { video: true, audio: true },
        { video: true },
        { audio: true },
    ];
    let lastError = null;
    for (const constraints of attempts) {
        try {
            return await navigator.mediaDevices.getUserMedia(constraints);
        } catch (err) {
            lastError = err;
        }
    }
    throw lastError;
}

/* ----------------------------- Folder ------------------------------ */

async function ensureHandlePermission(handle, mode, { interactive = false } = {}) {
    if (!handle) return false;
    if (typeof handle.queryPermission !== 'function') return true;
    try {
        if ((await handle.queryPermission({ mode })) === 'granted') return true;
        if (!interactive || typeof handle.requestPermission !== 'function') return false;
        return (await handle.requestPermission({ mode })) === 'granted';
    } catch {
        return false;
    }
}

function updateFolderUi(permissionState) {
    if (!state.dirHandle) {
        folderNameEl.textContent = 'не выбрана';
        folderNameEl.classList.remove('is-set');
        return;
    }
    const suffix = permissionState === 'granted' ? '' : ' (доступ нужно подтвердить)';
    folderNameEl.textContent = state.dirHandle.name + suffix;
    folderNameEl.classList.add('is-set');
}

async function restoreFolder() {
    let stored = null;
    try {
        stored = await idbGet(STORE_SETTINGS, 'dirHandle');
    } catch {
        stored = null;
    }
    if (!stored?.value) {
        updateFolderUi(null);
        return;
    }
    state.dirHandle = stored.value;
    const permission = typeof stored.value.queryPermission === 'function'
        ? await stored.value.queryPermission({ mode: 'readwrite' }).catch(() => 'prompt')
        : 'granted';
    updateFolderUi(permission);
}

async function chooseFolder() {
    if (!window.showDirectoryPicker) {
        setStatus('Chrome не поддерживает выбор папки.', 'error');
        return;
    }
    try {
        const handle = await window.showDirectoryPicker({ id: 'recorder-output', mode: 'readwrite' });
        state.dirHandle = handle;
        await idbPut(STORE_SETTINGS, { key: 'dirHandle', value: handle });
        const granted = await ensureHandlePermission(handle, 'readwrite', { interactive: true });
        updateFolderUi(granted ? 'granted' : 'prompt');
        setStatus(granted
            ? 'Папка для записей: ' + handle.name
            : 'Папка выбрана, но Chrome не подтвердил доступ на запись.', granted ? 'ok' : 'warn');
    } catch (err) {
        if (err?.name === 'AbortError') return;
        setStatus('Не удалось выбрать папку: ' + describeError(err), 'error');
    }
}

/* ---------------------------- Recording ---------------------------- */

function setControlsLocked(locked) {
    startBtn.disabled = locked;
    stopBtn.disabled = !locked;
    camSel.disabled = locked;
    micSel.disabled = locked;
    codecSel.disabled = locked;
    resSel.disabled = locked;
    fpsSel.disabled = locked;
    folderBtn.disabled = locked;
    workplaceInput.disabled = locked;
    serverInput.disabled = locked;
    dateCheck.disabled = locked;
    serverTimeCheck.disabled = locked;
    serverTimeLabel.classList.toggle('is-locked', locked);
}

function tickTimer() {
    timerEl.textContent = formatDuration(performance.now() - state.startedAt);
}

function updateSize() {
    sizeEl.textContent = formatSize(state.bytes);
}

/* ----------------- Canvas capture / date overlay -------------------- */

function fillRoundedRect(ctx, x, y, width, height, radius) {
    const r = Math.min(radius, width / 2, height / 2);
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + width, y, x + width, y + height, r);
    ctx.arcTo(x + width, y + height, x, y + height, r);
    ctx.arcTo(x, y + height, x, y, r);
    ctx.arcTo(x, y, x + width, y, r);
    ctx.closePath();
}

function drawCanvasFrame(capture) {
    if (preview.readyState < 2 || !preview.videoWidth) return;
    const { ctx, canvas } = capture;
    const width = canvas.width;
    const height = canvas.height;

    // Вписываем кадр камеры в выбранное разрешение с сохранением пропорций.
    // Если камера не умеет выбранный режим, получаем нужный размер файла,
    // а не исходный размер её потока.
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, width, height);

    const scale = Math.min(width / preview.videoWidth, height / preview.videoHeight);
    const frameWidth = Math.max(1, Math.round(preview.videoWidth * scale));
    const frameHeight = Math.max(1, Math.round(preview.videoHeight * scale));
    const offsetX = Math.round((width - frameWidth) / 2);
    const offsetY = Math.round((height - frameHeight) / 2);
    ctx.drawImage(preview, offsetX, offsetY, frameWidth, frameHeight);

    if (!capture.drawDate) return;

    const label = formatOverlayTimestamp(currentDisplayDate());
    const fontSize = Math.max(14, Math.round(height * 0.02));
    const pad = Math.round(fontSize * 0.33);
    const margin = pad;
    const boxHeight = Math.ceil(fontSize + pad * 2);

    ctx.font = `600 ${fontSize}px system-ui, "Segoe UI", Roboto, sans-serif`;
    ctx.textBaseline = 'top';
    const textWidth = ctx.measureText(label).width;

    ctx.fillStyle = 'rgba(0, 0, 0, 0.55)';
    fillRoundedRect(ctx, margin, margin, Math.ceil(textWidth + pad * 2), boxHeight,
        Math.round(fontSize * 0.3));
    ctx.fill();

    ctx.fillStyle = '#ffffff';
    ctx.fillText(label, margin + pad, margin + pad + 1);
}

function startCanvasCapture(videoTrack, { drawDate, width, height }) {
    const fps = selectedFps();
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('браузер не дал 2D-контекст для записи через canvas');

    let stream = canvas.captureStream(0);
    let track = stream.getVideoTracks()[0];
    let canRequestFrame = typeof track?.requestFrame === 'function';
    if (!canRequestFrame) {
        // Без requestFrame поток с fps=0 не отдаст ни одного кадра.
        stream.getTracks().forEach((item) => item.stop());
        stream = canvas.captureStream(fps);
        track = stream.getVideoTracks()[0];
    }

    const capture = {
        canvas,
        ctx,
        stream,
        track,
        canRequestFrame,
        drawDate: Boolean(drawDate),
        active: true,
        timerId: null,
    };
    const draw = () => {
        if (!capture.active) return;
        drawCanvasFrame(capture);
        if (capture.canRequestFrame) capture.track.requestFrame();
    };

    draw();
    capture.timerId = setInterval(draw, Math.round(1000 / fps));
    return capture;
}

function stopCanvasCapture() {
    const capture = state.canvasCapture;
    if (!capture) return;
    state.canvasCapture = null;
    capture.active = false;
    clearInterval(capture.timerId);
    capture.stream.getTracks().forEach((track) => track.stop());
}

function updateTimeOverlay() {
    if (!dateCheck.checked) {
        timeOverlay.hidden = true;
        return;
    }
    timeOverlay.hidden = false;
    timeOverlay.textContent = formatOverlayTimestamp(currentDisplayDate());
}

function onData(chunk) {
    if (!chunk || chunk.size === 0) return;
    state.bytes += chunk.size;
    updateSize();

    if (!state.writable) return;
    const writable = state.writable;
    state.writeQueue = state.writeQueue
        .then(() => writable.write(chunk))
        .catch((err) => {
            state.writeError = err;
            setStatus('Ошибка записи на диск: ' + describeError(err) + '. Останавливаю запись.', 'error');
            stopRecording();
        });
}

async function uniqueFileName(dirHandle, base, ext) {
    for (let index = 1; index <= 99; index += 1) {
        const name = index === 1 ? `${base}${ext}` : `${base}-${index}${ext}`;
        try {
            await dirHandle.getFileHandle(name);
        } catch (err) {
            if (err?.name === 'NotFoundError') return name;
            throw err;
        }
    }
    throw new Error('не удалось подобрать свободное имя файла');
}

async function abortWritable() {
    if (!state.writable) return;
    const writable = state.writable;
    state.writable = null;
    state.fileHandle = null;
    try {
        await writable.abort();
    } catch { /* ignore */ }
}

async function startRecording() {
    if (state.recorder) return;
    // Блокируем все контролы сразу: подготовка записи содержит await'ы
    // (права, микрофон, создание файла), во время которых настройки менять нельзя.
    setControlsLocked(true);
    stopBtn.disabled = true;

    const unlockControls = () => {
        setControlsLocked(false);
        if (!state.previewStream) startBtn.disabled = true;
    };

    const videoTrack = state.previewStream?.getVideoTracks()[0];
    if (!videoTrack || videoTrack.readyState !== 'live') {
        unlockControls();
        setStatus('Нет видеопотока. Выберите камеру и дождитесь предпросмотра.', 'error');
        return;
    }
    if (!state.dirHandle) {
        unlockControls();
        setStatus('Выберите папку для записей — файлу нужно место на диске.', 'error');
        return;
    }
    // requestPermission требует жеста пользователя, поэтому спрашиваем до остальных await
    if (!(await ensureHandlePermission(state.dirHandle, 'readwrite', { interactive: true }))) {
        unlockControls();
        setStatus('Нет доступа на запись в папку «' + state.dirHandle.name + '». Выберите папку заново.', 'error');
        return;
    }

    releaseMic();
    if (state.micId) {
        try {
            state.micStream = await navigator.mediaDevices.getUserMedia({
                audio: {
                    deviceId: { exact: state.micId },
                    echoCancellation: false,
                    noiseSuppression: false,
                    autoGainControl: false,
                },
                video: false,
            });
        } catch (err) {
            setStatus('Микрофон недоступен, пишу без звука: ' + describeError(err), 'error');
        }
    }
    const audioTracks = state.micStream ? state.micStream.getAudioTracks() : [];

    const mimeType = resolveMime(codecSel.value, audioTracks.length > 0);
    if (!mimeType) {
        releaseMic();
        unlockControls();
        setStatus('Браузер не поддерживает кодек ' + codecSel.value.toUpperCase() +
            ' — выберите другой кодек.', 'error');
        return;
    }

    if (dateCheck.checked && serverTimeCheck.checked &&
        (state.serverSyncPending || !Number.isFinite(state.serverTimeOffsetMs))) {
        releaseMic();
        unlockControls();
        setStatus('Время сервера ещё не синхронизировано. Включите «Время сервера» заново и дождитесь синхронизации.', 'warn');
        return;
    }

    const startedAtWall = Date.now();
    state.bytes = 0;
    state.writeError = null;
    state.writable = null;
    state.fileHandle = null;

    let fileName;
    try {
        fileName = await uniqueFileName(state.dirHandle, makeFileName(), extensionForMime(mimeType));
        state.fileHandle = await state.dirHandle.getFileHandle(fileName, { create: true });
        state.writable = await state.fileHandle.createWritable();
    } catch (err) {
        releaseMic();
        unlockControls();
        setStatus('Не удалось создать файл в папке «' + state.dirHandle.name + '»: ' + describeError(err), 'error');
        return;
    }

    // Если нужна дата или камера не умеет выбранное разрешение — пишем
    // canvas с нужным размером кадра и (при необходимости) надписью.
    // Звук берём отдельной дорожкой. Так файл всегда получает выбранное
    // разрешение, даже если камера отдаёт своё исходное.
    const target = selectedResolution();
    const settings = videoTrack.getSettings ? videoTrack.getSettings() : {};
    const actual = {
        width: preview.videoWidth || settings.width || target.width,
        height: preview.videoHeight || settings.height || target.height,
    };
    const needsScaling = actual.width !== target.width || actual.height !== target.height ||
        (settings.width && settings.width !== target.width) ||
        (settings.height && settings.height !== target.height);

    let recordVideoTrack = videoTrack;
    stopCanvasCapture();
    if (dateCheck.checked || needsScaling) {
        try {
            state.canvasCapture = startCanvasCapture(videoTrack, {
                drawDate: dateCheck.checked,
                width: target.width,
                height: target.height,
            });
            recordVideoTrack = state.canvasCapture.track;
        } catch (err) {
            await abortWritable();
            releaseMic();
            unlockControls();
            setStatus('Не удалось подготовить кадр записи: ' + describeError(err), 'error');
            return;
        }
    }

    let recorder;
    try {
        recorder = new MediaRecorder(new MediaStream([recordVideoTrack, ...audioTracks]), {
            mimeType,
            videoBitsPerSecond: VIDEO_BITRATE,
            audioBitsPerSecond: audioTracks.length ? AUDIO_BITRATE : undefined,
        });
    } catch (err) {
        stopCanvasCapture();
        await abortWritable();
        releaseMic();
        unlockControls();
        setStatus('Не удалось создать рекордер (' + codecSel.value.toUpperCase() +
            ', возможно кодек не поддерживается): ' + describeError(err), 'error');
        return;
    }

    recorder.ondataavailable = (event) => onData(event.data);
    recorder.onerror = (event) => {
        setStatus('Ошибка записи: ' + describeError(event.error || event), 'error');
        stopRecording();
    };
    // recorder.mimeType — фактический тип, который выбрал браузер
    // (может отличаться регистром/профилем от запрошенного).
    const actualMime = recorder.mimeType || mimeType;
    const meta = { fileName, startedAtWall, mimeType: actualMime };
    recorder.onstop = () => {
        void finalizeRecording(meta);
    };

    state.recordingMeta = meta;
    state.recorder = recorder;
    state.stopping = false;
    state.startedAt = performance.now();

    timerEl.textContent = '00:00';
    updateSize();
    recFlag.hidden = false;
    setControlsLocked(true);
    state.timerId = setInterval(tickTimer, 200);

    try {
        recorder.start(TIMESLICE_MS);
    } catch (err) {
        state.recorder = null;
        state.recordingMeta = null;
        clearInterval(state.timerId);
        state.timerId = null;
        recFlag.hidden = true;
        stopCanvasCapture();
        await abortWritable();
        releaseMic();
        unlockControls();
        setStatus('Не удалось начать запись: ' + describeError(err), 'error');
        return;
    }
    setStatus(`Идёт запись → ${fileName} (${target.width}×${target.height}, ${selectedFps()} FPS)`);
}

function stopRecording() {
    const recorder = state.recorder;
    if (!recorder || state.stopping) return;
    state.stopping = true;
    stopBtn.disabled = true;
    if (recorder.state !== 'inactive') {
        try {
            recorder.stop();
        } catch (err) {
            setStatus('Не удалось остановить запись: ' + describeError(err), 'error');
            // stop() не сработал — принудительно финализируем запись,
            // иначе UI и state.recorder останутся заблокированными навсегда.
            const meta = state.recordingMeta;
            recorder.onstop = null;
            if (meta) {
                void finalizeRecording(meta);
            } else {
                state.recorder = null;
                state.stopping = false;
                state.recordingMeta = null;
                clearInterval(state.timerId);
                state.timerId = null;
                recFlag.hidden = true;
                stopCanvasCapture();
                releaseMic();
                setControlsLocked(false);
                startBtn.disabled = !state.previewStream;
            }
        }
    }
}

async function finalizeRecording({ fileName, startedAtWall, mimeType }) {
    if (!state.recorder) return;
    state.recorder = null;
    state.recordingMeta = null;
    clearInterval(state.timerId);
    state.timerId = null;
    recFlag.hidden = true;
    stopCanvasCapture();

    try {
        await state.writeQueue;
    } catch { /* ошибка уже обработана в onData */ }

    let savedOk = false;
    if (state.writable) {
        try {
            await state.writable.close();
            savedOk = !state.writeError;
        } catch (err) {
            state.writeError = state.writeError || err;
        }
        state.writable = null;
    }

    const fileHandle = state.fileHandle;
    state.fileHandle = null;

    releaseMic();
    setControlsLocked(false);
    if (!state.previewStream) startBtn.disabled = true;

    const durationMs = Math.round(performance.now() - state.startedAt);

    if (!savedOk) {
        setStatus('Запись остановлена из-за ошибки записи: ' + describeError(state.writeError), 'error');
        return;
    }

    let size = state.bytes;
    try {
        size = (await fileHandle.getFile()).size;
    } catch { /* останется размер по посчитанным чанкам */ }

    const record = {
        id: crypto.randomUUID(),
        fileName,
        folderName: state.dirHandle?.name || '',
        dirHandle: state.dirHandle,
        workplace: state.workplace,
        createdAt: new Date(startedAtWall).toISOString(),
        durationMs,
        size,
        mimeType,
        status: 'saved',
        sentAt: null,
        serverFileName: null,
        error: null,
    };
    state.records.unshift(record);
    await saveRecord(record);
    renderRecords();

    const target = state.serverUrl.trim();
    setStatusIfIdle(`Сохранено: ${fileName} · ${formatDuration(durationMs)} · ${formatSize(size)}` +
        (target ? '. Отправляю на ' + target : '. Адрес сервера не задан — файл не отправлен.'),
        target ? 'info' : 'warn');

    if (target) await uploadRecordToServer(record, { interactive: false });
}

/* ----------------------------- Upload ------------------------------ */

// Если страница открыта по https, браузер заблокирует запрос к http-адресу
// (mixed content). Для того же хоста молча поднимаем схему до https.
function resolveServerBase() {
    const base = state.serverUrl.trim();
    if (!base) throw new Error('не задан адрес сервера');
    if (window.location.protocol !== 'https:' || !/^http:\/\//i.test(base)) return base;

    let host = '';
    try {
        host = new URL(base).hostname;
    } catch {
        host = '';
    }
    if (host && host === window.location.hostname) {
        return 'https://' + base.slice('http://'.length);
    }
    throw new Error(
        'страница открыта по https, а сервер указан по http (' + base +
        ') — браузер заблокирует отправку. Укажите https-адрес сервера.'
    );
}

function buildUploadUrl(record) {
    const base = resolveServerBase();
    let url;
    try {
        url = new URL(base.replace(/\/+$/, '') + API_PATH);
    } catch {
        throw new Error('некорректный адрес сервера: ' + base);
    }
    url.searchParams.set('workplace', record.workplace || '');
    url.searchParams.set('recordedAt', record.createdAt);
    url.searchParams.set('durationMs', String(record.durationMs || 0));
    url.searchParams.set('fileName', record.fileName);
    return url.toString();
}

function parseJsonText(text) {
    if (!text) return null;
    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
}

function uploadFileWithProgress(url, file, { mimeType, onProgress }) {
    return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', url, true);
        xhr.timeout = UPLOAD_TIMEOUT_MS;
        xhr.setRequestHeader('Content-Type', mimeType || 'video/webm');

        xhr.upload.onprogress = (event) => {
            if (!event.lengthComputable || !event.total) return;
            onProgress(event.loaded / event.total);
        };

        xhr.onload = () => resolve({
            ok: xhr.status >= 200 && xhr.status < 300,
            status: xhr.status,
            text: xhr.responseText,
        });

        xhr.onerror = () => {
            const err = new TypeError('не удалось подключиться к серверу');
            reject(err);
        };

        xhr.ontimeout = () => {
            const err = new Error(`превышено время ожидания (${Math.round(UPLOAD_TIMEOUT_MS / 1000)} с)`);
            err.name = 'TimeoutError';
            reject(err);
        };

        xhr.onabort = () => {
            const err = new Error('отправка отменена');
            err.name = 'AbortError';
            reject(err);
        };

        xhr.send(file);
    });
}

async function uploadRecordToServer(record, { interactive = false } = {}) {
    if (!state.serverUrl.trim()) return;

    record.status = 'sending';
    record.error = null;
    record.progress = 0;
    await saveRecord(record);
    renderRecords();

    try {
        if (!(await ensureHandlePermission(record.dirHandle, 'read', { interactive }))) {
            throw new Error('нет доступа к папке записи — нажмите «Отправить» и подтвердите разрешение');
        }
        const url = buildUploadUrl(record);
        const file = await (await record.dirHandle.getFileHandle(record.fileName)).getFile();
        const response = await uploadFileWithProgress(url, file, {
            mimeType: record.mimeType,
            onProgress: (fraction) => {
                const percent = Math.min(100, Math.max(0, Math.round(fraction * 100)));
                if (percent === record.progress) return;
                record.progress = percent;
                updateSendingButton(record);
            },
        });
        const payload = parseJsonText(response.text);
        if (!response.ok) {
            throw new Error(`сервер ответил ${response.status}` + (payload?.error ? ': ' + payload.error : ''));
        }

        record.status = 'sent';
        record.sentAt = new Date().toISOString();
        record.serverFileName = payload?.fileName || null;
        record.error = null;
        await saveRecord(record);
        renderRecords();
        let shownTarget = state.serverUrl.trim();
        try {
            shownTarget = resolveServerBase();
        } catch { /* оставляем введённый адрес */ }
        setStatusIfIdle(`Отправлено: ${record.fileName} → ${shownTarget}`, 'ok');
    } catch (err) {
        record.status = 'error';
        record.error = describeError(err);
        await saveRecord(record);
        renderRecords();
        setStatusIfIdle(`Не удалось отправить ${record.fileName}: ${record.error}`, 'error');
    }
}

async function sendRecordManually(id) {
    const record = state.records.find((item) => item.id === id);
    if (!record || record.status === 'sending') return;
    if (!state.serverUrl.trim()) {
        setStatus('Укажите адрес сервера приёма файлов.', 'error');
        return;
    }
    await uploadRecordToServer(record, { interactive: true });
}

async function removeRecord(id) {
    const record = state.records.find((item) => item.id === id);
    if (!record || record.status === 'sending') return;

    const confirmed = window.confirm(
        'Удалить запись из истории?\n\n' + record.fileName + '\n\nФайл на диске останется на месте.'
    );
    if (!confirmed) return;

    try {
        await idbDelete(STORE_RECORDS, id);
    } catch (err) {
        setStatus('Не удалось удалить запись из истории: ' + describeError(err), 'error');
        return;
    }

    state.records = state.records.filter((item) => item.id !== id);
    renderRecords();
    setStatus('Запись удалена из истории: ' + record.fileName + ' (файл на диске не тронут).', 'ok');
}

/* --------------------------- Records UI ---------------------------- */

function sendingLabel(record) {
    return Number.isFinite(record.progress) ? `Отправка… ${record.progress}%` : 'Отправка…';
}

function updateSendingButton(record) {
    const buttons = recordsEl.querySelectorAll('button[data-send-id]');
    for (const button of buttons) {
        if (button.dataset.sendId === record.id) {
            button.textContent = sendingLabel(record);
            break;
        }
    }
}

function renderRecords() {
    recordsEl.textContent = '';
    recordsEmptyEl.hidden = state.records.length > 0;

    state.records.forEach((record) => {
        const item = document.createElement('li');
        item.className = 'record';

        const main = document.createElement('div');
        main.className = 'record-main';

        const name = document.createElement('div');
        name.className = 'record-name';
        name.textContent = record.fileName;
        name.title = record.fileName;

        const meta = document.createElement('div');
        meta.className = 'record-meta';
        const parts = [
            'рабочее место: ' + (record.workplace || '—'),
            'папка: ' + (record.folderName || '—'),
            formatDateTime(record.createdAt),
            formatDuration(record.durationMs),
            formatSize(record.size || 0),
        ];
        if (record.status === 'sent' && record.sentAt) {
            parts.push('отправлено ' + formatDateTime(record.sentAt));
        }
        if (record.status === 'error' && record.error) {
            parts.push(record.error);
        }
        meta.textContent = parts.join(' · ');
        meta.title = meta.textContent;

        main.append(name, meta);

        const chip = document.createElement('span');
        chip.className = 'chip chip--' + record.status;
        chip.textContent = STATUS_LABELS[record.status] || record.status;

        const sendBtn = document.createElement('button');
        sendBtn.type = 'button';
        sendBtn.dataset.sendId = record.id;
        sendBtn.textContent = record.status === 'sending' ? sendingLabel(record) : 'Отправить';
        sendBtn.disabled = record.status === 'sending' || !state.serverUrl.trim();
        sendBtn.addEventListener('click', () => {
            void sendRecordManually(record.id);
        });

        const deleteBtn = document.createElement('button');
        deleteBtn.type = 'button';
        deleteBtn.className = 'danger';
        deleteBtn.textContent = 'Удалить';
        deleteBtn.title = 'Удалить запись из истории (файл на диске останется)';
        deleteBtn.disabled = record.status === 'sending';
        deleteBtn.addEventListener('click', () => {
            void removeRecord(record.id);
        });

        item.append(main, chip, sendBtn, deleteBtn);
        recordsEl.append(item);
    });
}

/* --------------------------- Server time ---------------------------- */

function clearServerSyncErrorTimer() {
    if (state.serverSyncErrorTimer === null) return;
    clearTimeout(state.serverSyncErrorTimer);
    state.serverSyncErrorTimer = null;
}

function resetServerTimeSync() {
    clearServerSyncErrorTimer();
    state.serverTimeOffsetMs = null;
    // Отменяем результат незавершённой синхронизации, если она ещё идёт.
    state.serverSyncToken += 1;
    state.serverSyncPending = false;
    serverTimeLabel.classList.remove('is-synced');
    serverTimeLabel.removeAttribute('title');
    serverTimeState.textContent = '';
    serverTimeState.dataset.kind = '';
}

async function syncServerTime() {
    // Во время записи синхронизация не выполняется.
    if (state.recorder || state.serverSyncPending) return;

    clearServerSyncErrorTimer();
    const token = ++state.serverSyncToken;
    state.serverSyncPending = true;
    serverTimeState.textContent = 'синхронизация…';
    serverTimeState.dataset.kind = '';
    serverTimeLabel.classList.remove('is-synced');

    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = setTimeout(() => controller?.abort(), SERVER_TIME_TIMEOUT_MS);

    try {
        const base = resolveServerBase();
        const url = new URL(base.replace(/\/+$/, '') + TIME_API_PATH);
        const sentAt = Date.now();
        const response = await fetch(url.toString(), {
            cache: 'no-store',
            signal: controller?.signal,
        });
        const receivedAt = Date.now();
        if (!response.ok) throw new Error('сервер ответил ' + response.status);

        if (token !== state.serverSyncToken || !serverTimeCheck.checked) return;

        const payload = await response.json().catch(() => null);
        const serverNow = Number(payload?.now);
        if (!Number.isFinite(serverNow)) throw new Error('сервер не вернул время');

        // Компенсируем половину времени обмена запрос-ответ.
        state.serverTimeOffsetMs = serverNow + (receivedAt - sentAt) / 2 - receivedAt;

        const diff = state.serverTimeOffsetMs / 1000;
        const diffSeconds = Math.round(diff);
        const diffLabel = (diffSeconds >= 0 ? '+' : '') + diffSeconds + 'c';
        serverTimeLabel.classList.add('is-synced');
        serverTimeLabel.title = 'Время сервера синхронизировано. Разница с часами компьютера: ' +
            (diff >= 0 ? '+' : '') + diff.toFixed(2) + ' с';
        serverTimeState.textContent = 'Ok (' + diffLabel + ')';
        serverTimeState.dataset.kind = 'ok';
        setStatusIfIdle('Время сервера получено. Разница с часами компьютера: ' +
            (diff >= 0 ? '+' : '') + diff.toFixed(2) + ' с.', 'ok');
    } catch (err) {
        if (token !== state.serverSyncToken) return;
        resetServerTimeSync();
        serverTimeState.textContent = 'Ошибка';
        serverTimeState.dataset.kind = 'error';
        // Показываем «Ошибка» секунду, затем снимаем checkbox.
        state.serverSyncErrorTimer = setTimeout(() => {
            state.serverSyncErrorTimer = null;
            serverTimeCheck.checked = false;
            saveBoolPref(LS_SERVER_TIME, false);
            updateTimeOverlay();
        }, 1000);
        const reason = err?.name === 'AbortError'
            ? 'сервер не ответил за ' + Math.round(SERVER_TIME_TIMEOUT_MS / 1000) + ' с'
            : describeError(err);
        setStatusIfIdle('Не удалось синхронизировать время с сервером: ' + reason, 'error');
    } finally {
        clearTimeout(timer);
        if (token === state.serverSyncToken) {
            state.serverSyncPending = false;
            updateTimeOverlay();
        }
    }
}

/* ------------------------- Preferences ----------------------------- */

function loadBoolPref(key) {
    try {
        return localStorage.getItem(key) === '1';
    } catch {
        return false;
    }
}

function saveBoolPref(key, value) {
    try {
        localStorage.setItem(key, value ? '1' : '0');
    } catch { /* ignore */ }
}

function saveStringPref(key, value) {
    try {
        localStorage.setItem(key, value);
    } catch { /* ignore */ }
}

// Восстанавливаем значение select, только если оно есть в списке вариантов.
function applySelectPref(key, select) {
    try {
        const saved = localStorage.getItem(key);
        if (saved !== null && [...select.options].some((option) => option.value === saved)) {
            select.value = saved;
        }
    } catch { /* ignore */ }
}

function loadPrefs() {
    try {
        state.workplace = (localStorage.getItem(LS_WORKPLACE) || '').slice(0, WORKPLACE_MAX);
        const savedServer = localStorage.getItem(LS_SERVER_URL);
        state.serverUrl = savedServer === null ? DEFAULT_SERVER_URL : savedServer;
    } catch { /* localStorage может быть недоступен */ }
    workplaceInput.value = state.workplace;
    serverInput.value = state.serverUrl;

    // Параметры записи тоже запоминаем между запусками.
    applySelectPref(LS_FPS, fpsSel);
    applySelectPref(LS_RESOLUTION, resSel);
    applySelectPref(LS_CODEC, codecSel);

    // Состояние checkbox «Добавить дату» и «Время сервера» тоже запоминаем.
    dateCheck.checked = loadBoolPref(LS_ADD_DATE);
    serverTimeCheck.checked = loadBoolPref(LS_SERVER_TIME);
    updateTimeOverlay();
    if (serverTimeCheck.checked) void syncServerTime();
}

function saveWorkplace(value) {
    state.workplace = String(value).slice(0, WORKPLACE_MAX);
    try {
        localStorage.setItem(LS_WORKPLACE, state.workplace);
    } catch { /* ignore */ }
}

function saveServerUrl(value) {
    state.serverUrl = String(value).trim();
    try {
        localStorage.setItem(LS_SERVER_URL, state.serverUrl);
    } catch { /* ignore */ }
    // Адрес сменился — прежняя разница времени уже недействительна.
    if (serverTimeCheck.checked) {
        resetServerTimeSync();
        if (!state.recorder) void syncServerTime();
    }
    renderRecords();
}

/* ---------------------------- Codecs ------------------------------- */

function codecSupported(codec) {
    // проверяем и со звуком, и без — поддержка контейнера/кодека может отличаться
    return Boolean(resolveMime(codec, true) || resolveMime(codec, false));
}

function updateCodecAvailability() {
    [...codecSel.options].forEach((option) => {
        option.disabled = !codecSupported(option.value);
    });
    if (codecSel.selectedOptions[0]?.disabled) {
        const first = [...codecSel.options].find((option) => !option.disabled);
        if (first) codecSel.value = first.value;
    }
}

/* ----------------------------- Init -------------------------------- */

async function init() {
    if (!window.isSecureContext) {
        setStatus('Нужен https:// или http://localhost — Chrome блокирует камеру и запись на диск на других адресах.', 'error');
        return;
    }
    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
        setStatus('Браузер не поддерживает запись с камеры. Используйте Chrome.', 'error');
        return;
    }
    if (!window.showDirectoryPicker) {
        setStatus('Chrome не поддерживает File System Access API — нужен Chrome 86+ на Windows/Linux.', 'error');
        return;
    }

    // Сначала восстанавливаем сохранённые параметры, затем проверяем,
    // какие кодеки поддерживает браузер (неподдерживаемый отключится).
    loadPrefs();
    updateCodecAvailability();
    updateStageAspect();
    await loadRecords();
    renderRecords();
    await restoreFolder();

    try {
        const temp = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
        temp.getTracks().forEach((track) => track.stop());
    } catch {
        try {
            const temp = await requestPermissions();
            temp.getTracks().forEach((track) => track.stop());
        } catch (err) {
            setStatus('Нет доступа к устройствам: ' + describeError(err) +
                '\nРазрешите камеру и микрофон в настройках Chrome (значок слева от адреса).', 'error');
            return;
        }
    }

    await refreshDevices();
    if (!state.camId) {
        setStatus('Камера не найдена. Подключите камеру и обновите страницу.', 'error');
        return;
    }

    navigator.mediaDevices.addEventListener('devicechange', scheduleDeviceRefresh);

    const todo = [];
    if (!state.dirHandle) todo.push('выберите папку для записей');
    if (!state.workplace) todo.push('заполните рабочее место');
    if (!state.serverUrl) todo.push('укажите адрес сервера');
    setStatus(todo.length
        ? 'Готово. Осталось: ' + todo.join(', ') + '.'
        : `Готово к записи (${codecSel.value.toUpperCase()}, ${resSel.value}).`);
}

/* ---------------------------- Events ------------------------------- */

workplaceInput.addEventListener('input', () => {
    if (workplaceInput.value.length > WORKPLACE_MAX) {
        workplaceInput.value = workplaceInput.value.slice(0, WORKPLACE_MAX);
    }
    saveWorkplace(workplaceInput.value);
});

serverInput.addEventListener('change', () => {
    let value = serverInput.value.trim();
    if (value && !/^https?:\/\//i.test(value)) value = 'http://' + value;
    serverInput.value = value;
    saveServerUrl(value);
});

folderBtn.addEventListener('click', () => {
    void chooseFolder();
});

camSel.addEventListener('change', () => {
    state.camId = camSel.value;
    if (!state.recorder) void startPreview();
});

micSel.addEventListener('change', () => {
    state.micId = micSel.value;
});

resSel.addEventListener('change', () => {
    saveStringPref(LS_RESOLUTION, resSel.value);
    updateStageAspect();
    if (!state.recorder) void startPreview();
});

fpsSel.addEventListener('change', () => {
    saveStringPref(LS_FPS, fpsSel.value);
    if (!state.recorder) void startPreview();
});

codecSel.addEventListener('change', () => {
    saveStringPref(LS_CODEC, codecSel.value);
});

dateCheck.addEventListener('change', () => {
    saveBoolPref(LS_ADD_DATE, dateCheck.checked);
    updateTimeOverlay();
});

serverTimeCheck.addEventListener('change', () => {
    saveBoolPref(LS_SERVER_TIME, serverTimeCheck.checked);
    if (!serverTimeCheck.checked) {
        resetServerTimeSync();
        updateTimeOverlay();
        return;
    }
    void syncServerTime();
});

updateTimeOverlay();
setInterval(updateTimeOverlay, 500);

startBtn.addEventListener('click', () => {
    startRecording().catch((err) => {
        setStatus('Ошибка запуска записи: ' + describeError(err), 'error');
        setControlsLocked(false);
        if (!state.previewStream) startBtn.disabled = true;
    });
});

stopBtn.addEventListener('click', stopRecording);

window.addEventListener('beforeunload', (event) => {
    if (state.recorder) {
        event.preventDefault();
        // Для совместимости со старыми браузерами
        event.returnValue = true;
    }
});

/* -------------------------- Web App -------------------------------- */

// Регистрация service worker нужна, чтобы Chrome предлагал «Установить приложение».
// Кэширования нет — приложение всегда работает с сервером.
// function registerServiceWorker() {
//     if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
//     navigator.serviceWorker.register('sw.js').catch((err) => {
//         console.warn('Не удалось зарегистрировать service worker:', err);
//     });
// }

// registerServiceWorker();

void init();
