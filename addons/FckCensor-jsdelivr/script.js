(function() {
    "use strict"
    let bootAttempts = 0;
    const MAX_BOOT_ATTEMPTS = 120;
    function findWebpackChunkGlobal() {
        try {
            if (Array.isArray(window.webpackChunk_N_E)) return window.webpackChunk_N_E;
            for (const key of Object.keys(window)) {
                if (!/^webpackChunk/.test(key)) continue;
                try { if (Array.isArray(window[key])) return window[key]; } catch (e) {}
            }
        } catch (e) {}
        return null;
    }
    function retryBoot(reason) {
        bootAttempts++;
        window.__fckCensorStatus = { state: 'waiting', reason, attempts: bootAttempts };
        if (bootAttempts >= MAX_BOOT_ATTEMPTS) {
            window.__fckCensorStatus = { state: 'failed', reason, attempts: bootAttempts };
            console.error("[FckCensor] Не удалось дождаться загрузки Яндекс Музыки:", reason);
            return;
        }
        setTimeout(boot, 500);
    }
    function boot() {
    const webpackGlobal = findWebpackChunkGlobal();
    if (!webpackGlobal) {
        retryBoot("не найден webpackChunk* массив; возможна смена webpack-имени на сайте");
        return;
    }
    if (!window.pulsesyncApi) {
        retryBoot("не найден pulsesyncApi; проверьте загрузку pulsesync-shim");
        return;
    }
    if (window.__fckCensorInstalled) return;
    window.__fckCensorInstalled = true;
    const ADDON_NAME = "FckCensor";
    function log(...args) {
        console.debug("[" + ADDON_NAME + "]", ...args);
    }
    log("file-info diagnostics build 2026-11-27-b");

    /* == получение метода require из webpack == */
    let appRequire = null;

    webpackGlobal.push([[Symbol("requireGetter__" + ADDON_NAME)],
        {},
        (internalRequire) => {
            appRequire = internalRequire;
        }
    ]);
    webpackGlobal.pop();

    if (!appRequire) {
        window.__fckCensorInstalled = false;
        retryBoot("webpack require не получен");
        return;
    }


    // получение DI модуля (оно хранит все синглтоны необходимые для работы аддона)
    function findModule(...requiredStrings) {
        for (const id in appRequire.m) {
            try {
                const mod = appRequire(id);
                const moduleStr = Object.keys(mod);
                if (requiredStrings.every(str => moduleStr.includes(str))) {
                    return mod;
                }
            } catch(e) {
                log(`Ошибка при поиске модуля ${id}`, e);
            }
        }
        return null;
    }

    function findDiModule() {
        const exact = findModule("Dt", "P9", "Gr", "do");
        if (typeof exact?.Dt?.prototype?.get === 'function') return exact;

        // Export names are minified and change between Yandex deployments.
        // The service key is a stronger fallback anchor than those names.
        for (const id in appRequire.m) {
            try {
                if (!String(appRequire.m[id]).includes('GetFileInfoResource')) continue;
                const exports = appRequire(id);
                for (const candidate of Object.values(exports || {})) {
                    if (typeof candidate === 'function'
                        && typeof candidate.prototype?.get === 'function') {
                        log('DI module found through GetFileInfoResource fallback; webpack id:', id);
                        return { Dt: candidate };
                    }
                }
            } catch (e) {
                // Other module factories may not be safe to evaluate in isolation.
            }
        }
        return null;
    }

    const diModule = findDiModule();
    if (!diModule?.Dt) {
        window.__fckCensorInstalled = false;
        retryBoot("не найден DI-модуль GetFileInfoResource; возможно, сайт изменил внутренний API");
        return;
    }

    
    const di = diModule.Dt;
    const originalDiGet = di.prototype.get;
    const FILE_INFO_HOOK = Symbol('FckCensor.getFileInfoHook');

    // Патч прототипа класса и перехват реального DI-экземпляра — разные стадии.
    // Ресурс мог быть создан раньше и привязать метод к себе в constructor,
    // поэтому патч prototype сам по себе не означает, что плеер его использует.
    let hooked = false;
    let prototypeHooked = false;
    let diGetCalls = 0;
    let lastLookupError = null;
    function setInstanceHooked(source) {
        hooked = true;
        di.prototype.get = originalDiGet;
        window.__fckCensorStatus = {
            state: 'hooked',
            reason: 'GetFileInfoResource instance intercepted (' + source + ')',
            attempts: bootAttempts,
            diGetCalls
        };
        log("Экземпляр GetFileInfoResource перехвачен через", source);
    }
    function tryHookGetFileInfo(candidate, source) {
        if (hooked || !candidate || typeof candidate.getFileInfo !== 'function') return false;
        const method = candidate.getFileInfo;
        const isPrototype = source.includes('prototype');
        if (method[FILE_INFO_HOOK]) {
            if (isPrototype) prototypeHooked = true;
            else setInstanceHooked(source + ', метод уже обёрнут на prototype');
            return true;
        }
        try {
            hookMethods(candidate, FILE_INFO_HOOK);
            if (isPrototype) {
                prototypeHooked = true;
                window.__fckCensorStatus = {
                    state: 'prototype-hooked',
                    reason: 'Класс GetFileInfoResource пропатчен; экземпляр плеера ещё не подтверждён',
                    attempts: bootAttempts,
                    diGetCalls
                };
                log("Prototype getFileInfo пропатчен; ожидаю экземпляр DI, используемый плеером:", source);
            } else {
                setInstanceHooked(source);
            }
            return true;
        } catch (e) {
            console.error("[FckCensor] Не удалось установить перехват getFileInfo:", e);
            return false;
        }
    }
    di.prototype.get = function(_) {
        const result = originalDiGet.apply(this, arguments);
        if (!hooked) {
            diGetCalls++;
            if (diGetCalls <= 5) log("Вызов DI.get после инъекции; args:", arguments[0]);
            if (!tryHookGetFileInfo(result, 'результат DI.get')) {
                try {
                    const gfir = this.shared?.get?.("GetFileInfoResource");
                    tryHookGetFileInfo(gfir, 'DI shared registry');
                } catch (e) {
                    const message = e?.message || String(e);
                    if (message !== lastLookupError) {
                        lastLookupError = message;
                        log("DI пока не предоставляет GetFileInfoResource:", message);
                    }
                }
            }
            if (!hooked) {
                window.__fckCensorStatus = {
                    state: prototypeHooked ? 'prototype-hooked' : 'waiting',
                    reason: prototypeHooked
                        ? 'Prototype patched; actual player instance not seen yet'
                        : 'DI hook armed; GetFileInfoResource instance not seen yet',
                    attempts: bootAttempts,
                    diGetCalls
                };
                if (diGetCalls === 1) log("DI hook активен; ожидаю экземпляр GetFileInfoResource");
            }
        }
        return result;
    };

    // На dom-ready сервис уже мог быть разрешён DI-контейнером. Ищем класс
    // среди загруженных модулей и патчим prototype, но продолжаем отслеживать
    // DI.get до обнаружения именно того экземпляра, который использует плеер.
    function findPreloadedGetFileInfo() {
        for (const id in appRequire.m) {
            let source = '';
            try { source = String(appRequire.m[id]); } catch (e) {}
            if (!source.includes('GetFileInfoResource') && !source.includes('getFileInfo')) continue;
            try {
                const exports = appRequire(id);
                const candidates = [exports, ...Object.values(exports || {})];
                for (const candidate of candidates) {
                    if (typeof candidate === 'function' && typeof candidate.prototype?.getFileInfo === 'function') {
                        return { target: candidate.prototype, source: 'webpack module ' + id + ' prototype' };
                    }
                    if (candidate && typeof candidate.getFileInfo === 'function') {
                        return { target: candidate, source: 'webpack module ' + id + ' export' };
                    }
                }
            } catch (e) {
                // Некоторые модули нельзя безопасно оценить отдельно.
            }
        }
        return null;
    }
    const preloadedFileInfo = findPreloadedGetFileInfo();
    if (preloadedFileInfo) {
        tryHookGetFileInfo(preloadedFileInfo.target, preloadedFileInfo.source);
    } else {
        log("Класс getFileInfo не найден среди загруженных модулей; ожидание DI.get");
    }

    let _notificationComponentsCache = null;
    function getNotificationComponents() {
        if (_notificationComponentsCache) return _notificationComponentsCache;

        const notificationManager = findModule("Notification", "notification", "dismiss")
        const React = findModule("createElement", "cacheSignal", "createContext", "createRef", "forwardRef")
        const NotificationComponent = findModule("$W", "NX", "fJ", "cp", "hT", "OM", "DZ")
        const Typography = findModule("Caption", "Heading")
        const PaperComponent = findModule("Paper").Paper
        const styles = findModule("message", "cover", "image", "text")

        _notificationComponentsCache = {
            notificationManager: notificationManager,
            React: React,
            NotificationComponent: NotificationComponent,
            Typography: Typography,
            PaperComponent: PaperComponent,
            styles: styles
        }
        return _notificationComponentsCache;
    }

    function postNotification(caption, image = null) {
        const { notificationManager, React, NotificationComponent, Typography, PaperComponent, styles } = getNotificationComponents();
        const children = [];

        if (image) {
          const img = React.createElement(NotificationComponent.BW, {
            className: styles.image,
            src: image,
            alt: "cover",
            size: 100,
            fit: "cover",
            withAvatarReplace: true
          });

          const paper = React.createElement(PaperComponent, {
            className: styles.cover,
            radius: "s",
          }, img);

          children.push(paper);
        }

        const text = React.createElement(Typography.Caption, {
          className: styles.text,
          variant: "div",
          type: "controls",
          size: "m",
          "aria-hidden": true
        }, caption);

        children.push(text);

        const content = React.createElement("div", {
          className: styles.message
        }, ...children);

        const ctr = React.createElement(NotificationComponent.$W, { 
          message: content 
        });

        notificationManager.notification({
          message: ctr,
          options: { autoClose: 2e3, closeOnClick: true, pauseOnHover: true, draggable: false, single: true, containerId: "INFO"},
        });
    }

    function postNotificationWithCover(caption, trackId) {
        const currentTrack = pulsesyncApi.getCurrentTrack();
        const coverUri = currentTrack && currentTrack.id == trackId ? currentTrack.coverUri : null;
        postNotification(caption, coverUri);
    }

    // === диагностика: инструментируем MediaSource/SourceBuffer/<audio>, чтобы
    // видеть, ЧТО именно происходит с подменным треком в момент попытки играть,
    // а не гадать. Ставится один раз, не мешает обычным (незаменённым) трекам.
    // Ищи в консоли префикс [FckCensor][diag].
    (function installMediaDiagnostics() {
        if (window.__fckcensorMediaDiagInstalled) return;
        window.__fckcensorMediaDiagInstalled = true;
        const dlog = (...args) => console.debug("[FckCensor][diag]", ...args);

        if (window.MediaSource && MediaSource.prototype.addSourceBuffer) {
            const origAdd = MediaSource.prototype.addSourceBuffer;
            MediaSource.prototype.addSourceBuffer = function (mimeCodec) {
                dlog("MediaSource.addSourceBuffer(", mimeCodec, ")");
                try {
                    const sb = origAdd.call(this, mimeCodec);
                    const origAppend = sb.appendBuffer;
                    sb.appendBuffer = function (chunk) {
                        try {
                            const len = chunk && (chunk.byteLength || (chunk.buffer && chunk.buffer.byteLength));
                            dlog("SourceBuffer.appendBuffer(", len, "bytes ) for mime", mimeCodec);
                        } catch (e) {}
                        return origAppend.apply(this, arguments);
                    };
                    sb.addEventListener("error", (ev) => dlog("SourceBuffer error event for mime", mimeCodec, ev));
                    return sb;
                } catch (e) {
                    dlog("addSourceBuffer БРОСИЛ ИСКЛЮЧЕНИЕ для mime", mimeCodec, "->", e.name, e.message);
                    throw e;
                }
            };
        }

        // Ловим 'error' на любом <audio>/<video>, который появляется на странице —
        // именно там окажется MediaError с кодом/сообщением, если плеер не смог
        // задекодировать то, что мы подсунули.
        document.addEventListener("error", (ev) => {
            const t = ev.target;
            if (t && (t.tagName === "AUDIO" || t.tagName === "VIDEO")) {
                const err = t.error;
                dlog("media element error:", err && { code: err.code, message: err.message }, "currentSrc:", t.currentSrc);
            }
        }, true);
    })();

    // === приведение скачанного трека к гарантированно проигрываемому виду ===
    // Предыдущие попытки (голый URL, blob с угаданным MIME, WAV-перекодировка,
    // File(.aac), data:-URL) трогали только downloadInfo.url/urls. Но у getFileInfo
    // (в отличие от старого getLocalFileDownloadInfo) downloadInfo содержит ещё
    // codec/container/bitrate и т.п. от ОРИГИНАЛЬНОГО (незаменённого) AAC-ответа.
    // Если плеер строит MSE SourceBuffer по этим полям, а не по факту байтов —
    // он создаст буфер под aac/mp4 и молча не сможет прочитать в нём MP3.
    // Здесь: 1) скачиваем и определяем реальный формат по сигнатуре байт,
    // 2) отдаём Blob (не data:/File с именем - это раньше путало роутер сайта),
    // 3) вдобавок патчим любые codec/container-подобные поля в downloadInfo,
    // чтобы они указывали на реальный формат файла, а не на исходный AAC.
    const blobUrlCache = new Map(); // trackId -> { url, format }

    function detectAudioFormat(buffer) {
        const bytes = new Uint8Array(buffer.slice(0, 12));
        // MP3: 'ID3' тег или frame sync 0xFFEx/0xFFFx
        if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
            return { mime: "audio/mpeg", codec: "mp3", container: "mp3" };
        }
        if (bytes[0] === 0xFF && (bytes[1] & 0xE0) === 0xE0) {
            return { mime: "audio/mpeg", codec: "mp3", container: "mp3" };
        }
        // M4A/AAC-в-MP4: 'ftyp' на 4-м байте
        if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
            return { mime: "audio/mp4", codec: "aac-mp4", container: "mp4" };
        }
        // FLAC
        if (bytes[0] === 0x66 && bytes[1] === 0x4C && bytes[2] === 0x61 && bytes[3] === 0x43) {
            return { mime: "audio/flac", codec: "flac", container: "flac" };
        }
        return { mime: "audio/mpeg", codec: "mp3", container: "mp3" }; // разумный дефолт для этого репозитория подмен
    }

    async function toPlayableBlobUrl(trackId, url) {
        if (blobUrlCache.has(trackId)) return blobUrlCache.get(trackId);

        const response = await fetch(url);
        if (!response.ok) throw new Error("Не удалось скачать подменный трек, статус " + response.status);
        const buffer = await response.arrayBuffer();
        const format = detectAudioFormat(buffer);

        const blob = new Blob([buffer], { type: format.mime });
        const blobUrl = URL.createObjectURL(blob);

        log("Подменный трек " + trackId + " определён как " + format.mime + " (" + Math.round(buffer.byteLength / 1024) + " КБ), blob-url создан");
        const result = { url: blobUrl, format: format, size: buffer.byteLength };
        blobUrlCache.set(trackId, result);
        return result;
    }

    // Ищет в объекте (максимум на 2 уровня вглубь) поля, похожие на указание
    // кодека/контейнера исходного (незаменённого) трека, и переписывает их под
    // реальный формат подменного файла. Имена полей у Яндекса не документированы
    // публично, поэтому ищем эвристически по значению, а не по конкретному ключу.
    function patchCodecFields(obj, format, depth, seen) {
        depth = depth || 0;
        seen = seen || new Set();
        if (!obj || typeof obj !== "object" || depth > 2 || seen.has(obj)) return;
        seen.add(obj);
        for (const key of Object.keys(obj)) {
            // URLs may contain codec-like path segments such as "aac192-mp4";
            // never recurse into url/urls fields or mutate the actual stream address.
            if (/url/i.test(key)) continue;
            let val;
            try { val = obj[key]; } catch (e) { continue; }
            if (typeof val === "string" && /aac|mp4a|m4a|flac|alac/i.test(val)) {
                log("Патчу поле downloadInfo." + key + ": \"" + val + "\" -> \"" + format.codec + "\"");
                obj[key] = format.codec;
            } else if (typeof val === "object" && val !== null) {
                patchCodecFields(val, format, depth + 1, seen);
            }
        }
    }

    // основной код аддона, выполняется после инициализации DI
    function hookMethods(gfir, hookMarker) {
        const originalGetFileInfo = gfir.getFileInfo;
        if (originalGetFileInfo?.[hookMarker]) return;
        let fileInfoCalls = 0;
        const wrappedGetFileInfo = async function (params, options) {
            const trackId = params && params.trackId;
            if (fileInfoCalls < 8) {
                log("getFileInfo вызван; trackId:", trackId ?? '(не передан)');
                fileInfoCalls++;
            }
            const original = await originalGetFileInfo.apply(this, arguments);
            await patchFileInfoPayload(original, trackId, 'DI getFileInfo');
            return original;
        };
        Object.defineProperty(wrappedGetFileInfo, hookMarker, { value: true });
        gfir.getFileInfo = wrappedGetFileInfo;
    }

    // === хранение подменных треков ===
    /* из базы данных */
    let localTracksUrlCache = {};
    let localTrackIds = [];

    async function getLocalTrackUrl(trackId) {
        if (localTracksUrlCache[trackId]) return localTracksUrlCache[trackId];

        const db = await openDB();
        return new Promise((resolve, reject) => {
            const tx = db.transaction("tracks", 'readonly');
            const store = tx.objectStore("tracks");
            const request = store.get(trackId); 

            request.onsuccess = () => {
                if (request.result && request.result.data) {
                    const url = URL.createObjectURL(request.result.data);
                    localTracksUrlCache[trackId] = url;
                    resolve(url);
                } else {
                    resolve(null);
                }
            };
            request.onerror = () => reject(request.error);
        });
    }

    // открытие базы данных
    let dbPromise = null;
    function openDB() {
        if (!dbPromise) {
            dbPromise = new Promise((resolve, reject) => {
                const request = indexedDB.open(ADDON_NAME + "Data", 3);

                request.onupgradeneeded = (event) => {
                    const db = event.target.result;
                    if (!db.objectStoreNames.contains("tracks")) {
                        db.createObjectStore("tracks", { keyPath: "id" });
                    }

                    if (!db.objectStoreNames.contains("remote_exceptions")) {
                        db.createObjectStore("remote_exceptions", { keyPath: "id" });
                    }

                    if (!db.objectStoreNames.contains("reported_tracks")) {
                        db.createObjectStore("reported_tracks", { keyPath: "id" });
                    }
                };

                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(request.error);
            });
        }
        return dbPromise;
    }

    // первоначальная загрузка треков из базы данных
    openDB().then(db => {
        const tx = db.transaction("tracks", 'readonly');
        const store = tx.objectStore("tracks");
        const request = store.getAllKeys(); 

        request.onsuccess = () => {
            localTrackIds = request.result;
            log("Loaded ", Object.keys(localTrackIds).length, "local tracks");
        };
    });

    /* из папки assets */
    let assetsTracks = {};
    function updateAssetsTracks() {
        fetch("http://localhost:2007/assets?name=" + ADDON_NAME)
            .then(response => response.json())
            .then(data => {
                Object.keys(data.files).forEach(file => {
                    const id = file.split(".")[0]
                    const url = "http://localhost:2007/assets/" + file + "?name=" + ADDON_NAME + "&"
                    assetsTracks[id] = url;
                });
                log("Tracks from assets:", assetsTracks);
            })
            .catch(err => {
                // локальный сервер assets (порт 2007, из PulseSync) не запущен в вашем моде - это нормально, просто нет локальных assets-треков
                log("Локальный сервер assets недоступен, пропускаем:", err.message);
            });
    }

    updateAssetsTracks();

    /* из репозитория */
    let remoteTracks = {};
    let remoteExceptions = [];
    let resolveRemoteTracksReady;
    const remoteTracksReady = new Promise(resolve => { resolveRemoteTracksReady = resolve; });

    fetch("https://cdn.jsdelivr.net/gh/Hazzz895/FckCensorData@main/list.json")
        .then(response => response.json())
        .then(data => {
            // Ссылки НА САМИ АУДИОФАЙЛЫ внутри списка тоже указывают на raw.githubusercontent.com —
            // переписываем и их на jsdelivr, иначе список подгрузится, а звук — нет.
            remoteTracks = {};
            for (const [id, url] of Object.entries(data.tracks)) {
                remoteTracks[id] = url.replace(
                    /^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/(?:refs\/heads\/)?([^/]+)\/(.+)$/,
                    'https://cdn.jsdelivr.net/gh/$1/$2@$3/$4'
                );
            }
            log("Tracks from remote repository:", remoteTracks);
            resolveRemoteTracksReady();
            openDB().then(db => {
                const tx = db.transaction("remote_exceptions", 'readonly');
                const store = tx.objectStore("remote_exceptions");
                const request = store.getAll();

                request.onsuccess = () => {
                    remoteExceptions = request.result.map(item => item.id);
                };
            });
        })
        .catch(err => {
            resolveRemoteTracksReady();
            console.error(`[${ADDON_NAME}] Ошибка при попытке получить список треков с удалённого репозитория: `, err)
        });

    // получение ссылки на трек
    function getReplaced(trackId) {
        if (!trackId) return null;
        trackId = String(trackId);
        let url = null;
        let src = null;
        if  (localTrackIds.includes(trackId)) {
            url = localTracksUrlCache[trackId];
            src = "local";
        }
        else if (assetsTracks[trackId]) {
            url = assetsTracks[trackId];
            src = "assets";
        }
        else if (remoteExceptions.includes(trackId)) {
            url = null;
            src = "remote_exception";
        }
        else if (remoteTracks[trackId]) {
            url = remoteTracks[trackId];
            src = "remote";
        }
        return url || src ? { url, src } : null;
    }

    function isReplaced(trackId) {
        const replacedData = getReplaced(trackId);
        return !!(replacedData && replacedData.src !== "remote_exception");
    }

    function getFileInfoObject(payload) {
        const candidates = [];
        if (Array.isArray(payload)) candidates.push(...payload);
        if (payload && typeof payload === 'object') {
            if (payload.result) {
                if (Array.isArray(payload.result)) candidates.push(...payload.result);
                else candidates.push(payload.result, payload.result.downloadInfo);
            }
            candidates.push(payload.downloadInfo, payload);
        }
        return candidates.find(candidate => candidate && typeof candidate === 'object' && Array.isArray(candidate.urls)) || null;
    }

    async function patchFileInfoPayload(payload, fallbackTrackId, source) {
        const info = getFileInfoObject(payload);
        const trackId = String(info?.trackId || fallbackTrackId || '');
        if (!info || !trackId) return false;
        const replacedTrack = getReplaced(trackId);
        if (!replacedTrack || replacedTrack.src === 'remote_exception') return false;

        let sourceUrl = replacedTrack.url;
        if (replacedTrack.src === 'local' && !sourceUrl) sourceUrl = await getLocalTrackUrl(trackId);
        if (!sourceUrl) return false;

        // All replacement sources are normalized to a Blob URL. The Yandex response
        // uses encraw for encrypted server audio; a local Blob is unencrypted raw media.
        const playable = await toPlayableBlobUrl(trackId, sourceUrl);
        info.urls = [playable.url];
        info.url = playable.url;
        info.codec = playable.format.codec;
        info.transport = 'raw';
        delete info.key;
        if (Object.prototype.hasOwnProperty.call(info, 'size')) info.size = playable.size;
        patchCodecFields(info, playable.format);
        log("Replacing track " + trackId + " via " + source + " (transport=raw, codec=" + playable.format.codec + ")");
        return true;
    }

    function installFileInfoFetchHook() {
        if (window.__fckCensorFetchHookInstalled) {
            log("Fetch-hook пропущен: перехват уже установлен ранее");
            return;
        }
        if (typeof window.fetch !== 'function') {
            log("Fetch-hook не установлен: window.fetch недоступен");
            return;
        }
        const originalFetch = window.fetch;
        let seenFileInfo = 0;
        try {
        window.fetch = async function (input, init) {
            const requestUrl = typeof input === 'string' ? input : (input && input.url) || String(input);
            const response = await originalFetch.apply(this, arguments);
            let parsedUrl;
            try { parsedUrl = new URL(requestUrl, window.location.href); } catch (e) { return response; }
            if (!/(?:^|\/)(?:get-)?file-info\/?$/i.test(parsedUrl.pathname) || !response.ok) return response;

            let payload;
            try { payload = await response.clone().json(); }
            catch (e) {
                console.error("[FckCensor] Не удалось прочитать JSON file-info:", e);
                return response;
            }
            const queryTrackId = parsedUrl.searchParams.get('trackId');
            if (seenFileInfo < 8) {
                log("Получен file-info fetch; trackId:", getFileInfoObject(payload)?.trackId || queryTrackId || '(не найден)');
                seenFileInfo++;
            }
            await Promise.race([remoteTracksReady, new Promise(resolve => setTimeout(resolve, 1500))]);
            let changed = false;
            try { changed = await patchFileInfoPayload(payload, queryTrackId, 'fetch response'); }
            catch (e) { console.error("[FckCensor] Ошибка подмены file-info response:", e); }
            if (!changed) return response;

            const headers = new Headers(response.headers);
            headers.delete('content-length');
            headers.delete('content-encoding');
            headers.delete('transfer-encoding');
            headers.set('content-type', 'application/json; charset=utf-8');
            return new Response(JSON.stringify(payload), {
                status: response.status,
                statusText: response.statusText,
                headers
            });
        };
        if (window.fetch === originalFetch) {
            log("Fetch-hook не установлен: присваивание window.fetch не сработало");
            return;
        }
        window.__fckCensorFetchHookInstalled = true;
        log("Fetch-hook file-info установлен");
        } catch (error) {
            log("Fetch-hook не установлен из-за ошибки:", error?.message || error);
        }
    }

    installFileInfoFetchHook();

    // апи для отправки заблюренных треков
    const api = {
        API_URL: "https://pzomqvgckpgkshxhpite.supabase.co/rest/v1/",
        KEY: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InB6b21xdmdja3Bna3NoeGhwaXRlIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzUwNTgzNDEsImV4cCI6MjA5MDYzNDM0MX0.ggCxM-ver3gDWUBWyhSBfy3n7rpdW8jtlxRQVCXkhNg",
        report(trackId, replaced) {
            if (!trackId) return;
            trackId = Number(trackId);
            if (isNaN(trackId) || this.reportedTracks.includes(trackId)) return;

            const targetTable = "reported_tracks";
            const body = {
                track_id: trackId,
                replaced
            }

            fetch(`${this.API_URL}${targetTable}`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "apikey": this.KEY,
                    "Authorization": `Bearer ${this.KEY}`,
                },
                body: JSON.stringify(body)
            })
            .then(response => {
                if (!response.ok) {
                    throw new Error(`Failed to report track. Status: ${response.status}`);
                }
                this.reportedTracks.push(trackId);
                openDB().then(db => {
                    const tx = db.transaction(targetTable, 'readwrite');
                    const store = tx.objectStore(targetTable);
                    store.put({ id: trackId });
                });
                log("Reported track " + trackId);
            })
            .catch(err => {
                console.error(`[${ADDON_NAME}] Failed to report track`, err);
            });
        },
        reportedTracks: [],
        loadReportedTracks() {
            openDB().then(db => {
                const tx = db.transaction("reported_tracks", 'readonly');
                const store = tx.objectStore("reported_tracks");
                const request = store.getAll();

                request.onsuccess = () => {
                    this.reportedTracks = request.result.map(item => item.id);
                };
            });
        },
        isReported(trackId) {
            if (!trackId) return;
            trackId = Number(trackId);
            return !isNaN(trackId) && this.reportedTracks.includes(trackId);
        }
    }

    api.loadReportedTracks();

    /* === контекстное меню подмены (сохранение в indexeddb) === */
    function onContextMenuReplaceClick(trackId, item) {
        const replaced = getReplaced(trackId);

        function reloadPlayer() { 
            const e = window.sonataState?.queueState?.currentEntity?.value?.entity;
            const mediaPlayer = window.sonataState?.currentMediaPlayer?.value?.currentMediaPlayer;
            if (e && mediaPlayer && e.entityData?.meta?.id == trackId) {
                mediaPlayer.reload(e);
                log("Player reloaded");
            }
        }

        function onSuccess() {
            reloadPlayer();
            updateReplaceItem(trackId, item);
            addReplacedMarks();
        }

        function notificate(replaced) {
            const text = !replaced ? "Трек успешно подменён" : "Трек восстановлен к оригиналу"
            postNotificationWithCover(text, trackId);
        }

        // если трек НЕ подменен, то открывается пикер файлов и затем он сохраняется в бд
        if (!replaced) {
            window.showOpenFilePicker({
                types:
                [
                    {
                        description: 'Аудио-файлы',
                        accept: { 'audio/*': ['.mp3', '.wav', '.ogg', '.flac'] }
                    }
                ],
                multiple: false 
            })
            .then(async (fileHandles) => {
                const fileHandle = fileHandles[0];

                const file = await fileHandle.getFile();
                if (!file.type.startsWith("audio/")) {
                    postNotification("Выбранный файл не является аудио-файлом.");
                    return;
                }
                const db = await openDB();

                localTrackIds.push(trackId)
                localTracksUrlCache[trackId] = URL.createObjectURL(file);

                const tx = db.transaction("tracks", 'readwrite');
                const store = tx.objectStore("tracks");
                
                store.put({ id: trackId, data: file });
                api.report(trackId, true);
                onSuccess();
                notificate(true);
                log("Added track " + trackId + " to local tracks");
            })
            .catch(err => {
                if (err.name !== 'AbortError') {
                    postNotification("Ошибка во время выбора файла, посмотрите консоль для подробной информации.")
                    console.error(`[${ADDON_NAME}] Ошибка при выборе файла:`, err);
                }
            });
        }
        // если трек есть в базе данных, то удаление
        else if (replaced.src == "local") {
            localTrackIds = localTrackIds.filter(id => id != trackId);
            
            if (localTracksUrlCache[trackId]) {
                URL.revokeObjectURL(localTracksUrlCache[trackId]);
                delete localTracksUrlCache[trackId];
            }
            
            openDB().then(db => {
                const tx = db.transaction("tracks", 'readwrite');
                const store = tx.objectStore("tracks");
                store.delete(trackId);
                onSuccess();
                notificate(false);
                log("Removed track " + trackId + " from local tracks");
            });
        }
        // если трек подменен из репозитория, то добавление в исключения
        else if (replaced.src == "remote") {
            remoteExceptions.push(trackId);
            openDB().then(db => {
                const tx = db.transaction("remote_exceptions", 'readwrite');
                const store = tx.objectStore("remote_exceptions");
                store.add({ id: trackId });
                onSuccess();
                notificate(true);
                log("Added track " + trackId + " to remote exceptions");
            });
        }
        // если трек в исключениях, то удаление оттуда
        else if (replaced.src == "remote_exception") {
            remoteExceptions = remoteExceptions.filter(id => id != trackId);
            openDB().then(db => {
                const tx = db.transaction("remote_exceptions", 'readwrite');
                const store = tx.objectStore("remote_exceptions");
                store.delete(trackId);
                onSuccess();
                notificate(false);
                log("Removed track " + trackId + " from remote exceptions");
            });
        }
        else {
            return;
        }
    }

    function updateReplaceItem(trackId, item) {
        const span = item.querySelector('span')
        const replaced = isReplaced(trackId);

        span.childNodes[0].firstElementChild.setAttribute("xlink:href", "/icons/sprite.svg#" + (replaced ? "close" : "edit") + "_xxs");
        span.childNodes[1].nodeValue = replaced ? "Удалить замену" : "Подменить трек";

        const ymTrackDownloadItem = item.parentElement?.querySelector('[data-test-id="CONTEXT_MENU_DOWNLOAD_BUTTON"]');
        if (ymTrackDownloadItem) {
            ymTrackDownloadItem.style.display = replaced ? "none" : "";
        }

        updateReportItem(trackId, item.parentElement?.querySelector('[data-test-id="CONTEXT_MENU_REPORT_BUTTON"]'))
    }

    function updateReportItem(trackId, item, forcedValue = undefined) {
        if (!item || !trackId) return;
        item.style.display = (forcedValue !== undefined && forcedValue !== null ? forcedValue : (api.isReported(trackId) || getReplaced(trackId))) ? "none" : "";
    }

    // следим за dom-изменениями
    const observer = new MutationObserver(mutations => {
        mutations.forEach(mutation => {
            mutation.addedNodes.forEach(node => {
                if (!(node instanceof HTMLElement)) return;
                // появилось ли контекстное меню трека?
                const trackMenuSelector = "[data-test-id='TRACK_CONTEXT_MENU']:not(:has([data-test-id='CONTEXT_MENU_REPLACE_BUTTON']))";
                const trackMenu = node.matches(trackMenuSelector) ? node : node.querySelector(trackMenuSelector);
                if (trackMenu) {
                    const button = (trackMenu.parentElement?.ariaLabelledByElements || trackMenu.ariaLabelledByElements)?.[0];
                    if (button) {
                        function createItems(trackId) {
                            const replaced = getReplaced(trackId);
                            if (trackId && replaced?.src != "assets") {
                                const downloadItem = trackMenu.querySelector('[data-test-id="CONTEXT_MENU_DOWNLOAD_BUTTON"]')
                                if (downloadItem) {
                                    // создаем кнопку подмены
                                    const replaceItem = downloadItem.cloneNode(true)
                                    replaceItem.setAttribute('data-test-id', 'CONTEXT_MENU_REPLACE_BUTTON');
                                    replaceItem.addEventListener('click', () => onContextMenuReplaceClick(trackId, replaceItem));

                                    downloadItem.parentElement.insertBefore(replaceItem, downloadItem.nextSibling);
                                    updateReplaceItem(trackId, replaceItem);

                                    // создаем кнопку репорта блюра
                                    const reportItem = downloadItem.cloneNode(true)
                                    reportItem.setAttribute('data-test-id', 'CONTEXT_MENU_REPORT_BUTTON');

                                    const span = reportItem.querySelector("span");
                                    span.childNodes[0].firstElementChild.setAttribute("xlink:href", "/icons/sprite.svg#" + "attention_xxxl");
                                    span.childNodes[1].nodeValue = "Сообщить о цензуре";

                                    reportItem.addEventListener('click', () => {
                                        api.report(trackId, false);
                                        updateReportItem(trackId, reportItem, true)
                                        postNotificationWithCover("Спасибо! Трек скоро будет добавлен в список автоматически заменяемых", trackId)
                                    });

                                    downloadItem.parentElement.insertBefore(reportItem, replaceItem.nextSibling);
                                    updateReportItem(trackId, reportItem)
                                }
                            }
                        }
                        // а относится ли контекстное меню к плееру?
                        if (button.matches("[data-test-id='PLAYERBAR_DESKTOP_CONTEXT_MENU_BUTTON'], [data-test-id='FULLSCREEN_PLAYER_CONTEXT_MENU_BUTTON']")) {
                            const entity = window.pulsesyncApi?.getCurrentTrack();
                            createItems(entity?.id)
                        }
                        else {
                            const source = button.closest('[class*="CommonTrack_root__"]')
                                || button.closest('[data-intersection-property-id*="track_"]');
                            if (source) {
                                const trackId = getTrackIdFromNode(source);
                                if (trackId) {
                                    createItems(trackId)
                                }
                            }
                        }
                    }
                }
            })
            
            queueReplacedMarkScan(mutation.target);
        });
    });
    observer.observe(document.body, { childList: true, subtree: true });

    /* === иконка подмены === */
    function createMark(node) {
        const metaCtr = node.querySelector('[class*="Meta_titleContainer__"]:not(:has(.Meta_replacedMarkContainer))')
        if (!metaCtr) return;
        const span = document.createElement("span");

        span.classList.add("Meta_replacedMarkContainer", "Meta_explicitMarkContainer__BxMQg")
        span.innerHTML = 
        `<svg 
            class="ExplicitMarkIcon_explicitMark__0BPeQ Meta_explicitMark__ocnCV Rkdd2vKC_3xa1eUdRdHP" 
            focusable="false" 
            aria-label="Трек подменен аддоном ${ADDON_NAME}" 
            data-test-id="REPLACED_MARK_ICON">
                <use xlink:href="/icons/sprite.svg#edit_xxs">
                </use>
        </svg>`

        const trackOptionsButton = metaCtr.querySelector(`div:has([data-test-id="PLAYERBAR_DESKTOP_CONTEXT_MENU_BUTTON"])`);
        if (trackOptionsButton) {
            metaCtr.insertBefore(span, trackOptionsButton);
        }
        else {
            metaCtr.appendChild(span)
        }

        span.addEventListener("mouseenter", (ev) => {
            removeTooltip();
            const tooltip = document.createElement("div");
            tooltip.id = "FckCensorTooltip";
            const bounding = ev.target.getBoundingClientRect();
            tooltip.innerHTML = 
            `<div 
                class="QhR4J536RmNHBB5bZYwF TooltipWithTitle_root__7jLY3" 
                data-test-id="TOOLTIP_WITH_TITLE" 
                tabindex="-1"
                role="tooltip" 
                style="position: absolute; left: 0px; top: 0px; visibility: visible; transform: translate(${bounding.left}px, ${bounding.top + bounding.height}px);">
                <div 
                    class="_MWOVuZRvUQdXKTMcOPx Ai2iRN9elHpk_u5splD6 _3_Mxw7Si7j2g4kWjlpR Fqg1VWCJUfasVVxqICeO">
                    <div 
                        class="TooltipWithTitle_text__ElBtq">
                        <span 
                            class="_MWOVuZRvUQdXKTMcOPx Ai2iRN9elHpk_u5splD6 ZYV27jeWd30QDXu4GhaH TooltipWithTitle_description__HsGcR"
                            >${ev.target.firstElementChild.ariaLabel}</span>
                    </div>
                </div>
                </div>`
            document.body.appendChild(tooltip);
            tooltip.addEventListener("mouseenter", (ev) => ev.target.remove());
        });
        span.addEventListener("mouseleave", (_) => removeTooltip());
    }

    function removeTooltip() {
        document.getElementById("FckCensorTooltip")?.remove();
    }

    function getTrackIdFromNode(node) {
        const intersectionNode = node.closest?.('[data-intersection-property-id*="track_"]') || node;
        const intersection = intersectionNode.dataset?.intersectionPropertyId;
        const intersectionId = intersection?.match(/track_(\d+)/)?.[1];
        if (intersectionId) return intersectionId;

        function findTrackId(value, depth = 0, seen = new Set()) {
            if (!value || typeof value !== 'object' || depth > 6 || seen.has(value)) return null;
            seen.add(value);
            const directId = value.track?.id || value.props?.track?.id;
            if (directId && /^\d+$/.test(String(directId))) return String(directId);
            for (const key of Object.keys(value)) {
                if (key === '_owner' || key === 'return' || key === 'child' || key === 'sibling'
                    || key === 'stateNode' || key === 'ref' || key.startsWith('__')) continue;
                try {
                    const found = findTrackId(value[key], depth + 1, seen);
                    if (found) return found;
                } catch (e) {}
            }
            return null;
        }

        for (let current = node, levels = 0; current && levels < 5; current = current.parentElement, levels++) {
            const fiberKey = Object.keys(current).find(key => key.startsWith('__reactFiber'));
            let fiber = fiberKey ? current[fiberKey] : null;
            for (let depth = 0; fiber && depth < 6; depth++, fiber = fiber.return) {
                const found = findTrackId(fiber.memoizedProps);
                if (found) return found;
            }
        }
        return null;
    }

    function addReplacedMarks(node = document.body) {
        const trackSelector = '[class*="CommonTrack_root__"], [data-intersection-property-id*="track_"]';
        const trackContainers = [
            ...(node.matches?.(trackSelector) ? [node] : []),
            ...node.querySelectorAll(trackSelector)
        ];
        trackContainers.forEach(ctr => {
            const trackId = getTrackIdFromNode(ctr);
            if (trackId) {
                const replaced = isReplaced(trackId);
                if (replaced) {
                    createMark(ctr);
                }
                else {
                    ctr.querySelector(".Meta_replacedMarkContainer")?.remove()
                }
            }
        })
        updatePlayerbarReplacedMark(node);
    }

    function updatePlayerbarReplacedMark(node = document.body) {
        try {
            const playerSelector = '[class*="PlayerBarDesktopWithBackgroundProgressBar_player__"], [data-test-id="PLAYERBAR_DESKTOP"], [data-test-id="FULLSCREEN_PLAYER_FULLSCREEN_CONTENT"]';
            const playerContainers = [
                ...(node.matches?.(playerSelector) ? [node] : []),
                ...node.querySelectorAll(playerSelector)
            ];
            if (playerContainers.length == 0) return;
            const entity = pulsesyncApi.getCurrentTrack();
            const replaced = isReplaced(entity?.id);
            playerContainers.forEach(ctr => {
                if (replaced) {
                    createMark(ctr);
                }
                else {
                    ctr.querySelectorAll(".Meta_replacedMarkContainer").forEach(rpctr => {
                        rpctr.remove();
                    })
                }
            })
        }
        catch (e) {
            console.error(e)
        }
    }

    let markScanQueued = false;
    const pendingMarkScanRoots = new Set();
    function queueReplacedMarkScan(root) {
        if (root?.querySelectorAll) pendingMarkScanRoots.add(root);
        if (markScanQueued) return;
        markScanQueued = true;
        requestAnimationFrame(() => {
            markScanQueued = false;
            const candidates = [...pendingMarkScanRoots];
            pendingMarkScanRoots.clear();
            const roots = candidates.filter(candidate =>
                !candidates.some(other => other !== candidate && other.contains?.(candidate))
            );
            roots.forEach(rootNode => addReplacedMarks(rootNode));
        });
    }

    window.pulsesyncApi._waitForPlayer(player => {
        updatePlayerbarReplacedMark()
        player.state?.queueState?.currentEntity?.onChange(() => updatePlayerbarReplacedMark())
    })

    addReplacedMarks();
    if (!hooked) {
        window.__fckCensorStatus = {
            state: prototypeHooked ? 'prototype-hooked' : 'waiting',
            reason: prototypeHooked
                ? 'Prototype patched; actual player instance not seen yet'
                : 'Bootstrap complete; waiting for GetFileInfoResource instance',
            attempts: bootAttempts,
            diGetCalls
        };
        console.log(prototypeHooked
            ? "[FckCensor] prototype getFileInfo пропатчен; экземпляр плеера пока не подтверждён"
            : "[FckCensor] bootstrap завершён; ожидание DI-экземпляра");
    }
    }
    boot();
})();
