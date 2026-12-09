// ==UserScript==
// @name         Gofile Folder & Mass Downloader
// @namespace    https://gofile.io/
// @version      1.4.0
// @description  Mass download Gofile folders (including multi-page folders, total folder size display, failed-file logging/retry, and server-busy bypass/skip) and automatically save any Gofile download inside a subfolder named after the Gofile folder in your Downloads directory.
// @author       Gemini
// @match        https://gofile.io/d/*
// @match        https://*.gofile.io/d/*
// @grant        GM_download
// @grant        GM_xmlhttpRequest
// @grant        GM_addStyle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        unsafeWindow
// @connect      gofile.io
// @connect      *.gofile.io
// @connect      *
// @downloadURL  https://raw.githubusercontent.com/wdos3/tampermonkey-scripts/main/gofile-userscripts/gofile-folder-downloader.user.js
// @updateURL    https://raw.githubusercontent.com/wdos3/tampermonkey-scripts/main/gofile-userscripts/gofile-folder-downloader.user.js
// @run-at       document-start
// ==/UserScript==

(function () {
    'use strict';

    const pageWindow = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;

    function normalizeConcurrency(val, fallback = 2) {
        const parsed = Math.floor(Number(val));
        if (!Number.isFinite(parsed) || parsed < 1) return fallback;
        return Math.min(parsed, 50);
    }

    // =========================================================================
    // State & Configuration
    // =========================================================================
    const state = {
        rootContentId: extractContentIdFromUrl(location.href),
        rootFolderName: '',
        accountToken: '',
        websiteToken: '',
        passwordHash: '',
        contentsById: new Map(), // contentId -> merged folder node from API
        fullyPagedIds: new Set(),
        files: [],               // flattened list of { id, name, rawName, size, link, serverBusy, folderPath, relPath, status, progress, error, selected, handle }
        failedLog: [],           // array of { id, relPath, error, time }
        isScanning: false,
        isDownloading: false,
        isPaused: false,
        concurrency: normalizeConcurrency(GM_getValue('gf_concurrency', 2), 2),
        interceptIndividual: GM_getValue('gf_intercept_individual', true),
        includeSubfolders: GM_getValue('gf_include_subfolders', true),
        skipServerBusy: GM_getValue('gf_skip_server_busy', false),
        silentMode: Boolean(GM_getValue('gf_silent_mode', false)),
        silentDirHandle: null,
        collapsed: GM_getValue('gf_collapsed', false),
        activeDownloads: 0,
        lastErrorBanner: ''
    };

    const uiRefs = {
        root: null,
        body: null,
        folderLabel: null,
        folderSizeLabel: null,
        summaryLabel: null,
        progressStats: null,
        overallBar: null,
        list: null,
        failedBox: null,
        failedList: null,
        banner: null,
        btnDownloadAll: null,
        btnRetryFailed: null,
        btnPause: null,
        btnCancel: null,
        btnRefresh: null,
        chkAll: null,
        concurrencyInput: null
    };

    // =========================================================================
    // Helpers
    // =========================================================================
    function extractContentIdFromUrl(url) {
        const match = String(url || '').match(/gofile\.io\/d\/([A-Za-z0-9_-]+)/i);
        return match ? match[1] : '';
    }

    function sanitizeSegment(name, fallback = 'gofile_item') {
        const cleaned = String(name || '')
            .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
            .replace(/\s+/g, ' ')
            .trim()
            .replace(/^\.+|\.+$/g, '');
        return cleaned || fallback;
    }

    function formatBytes(bytes) {
        const num = Number(bytes);
        if (!Number.isFinite(num) || num <= 0) return '0 B';
        const units = ['B', 'KB', 'MB', 'GB', 'TB'];
        const i = Math.min(Math.floor(Math.log(num) / Math.log(1024)), units.length - 1);
        const val = num / Math.pow(1024, i);
        return `${val.toFixed(i === 0 ? 0 : val >= 100 ? 0 : 1)} ${units[i]}`;
    }

    function getCookie(name) {
        const prefix = `${name}=`;
        const parts = document.cookie.split(';');
        for (const raw of parts) {
            const part = raw.trim();
            if (part.startsWith(prefix)) {
                return decodeURIComponent(part.slice(prefix.length));
            }
        }
        return '';
    }

    function getAccountToken() {
        if (state.accountToken) return state.accountToken;
        try {
            const lsToken = pageWindow.localStorage?.getItem('accountToken');
            if (lsToken) return lsToken;
        } catch (_) {}
        return getCookie('accountToken') || '';
    }

    async function sha256Hex(text) {
        const data = new TextEncoder().encode(text);
        const hashBuffer = await crypto.subtle.digest('SHA-256', data);
        return Array.from(new Uint8Array(hashBuffer))
            .map((b) => b.toString(16).padStart(2, '0'))
            .join('');
    }

    async function generateWebsiteToken(token) {
        if (state.websiteToken) return state.websiteToken;
        const t4 = Math.floor(Date.now() / 1000 / 14400);
        const lang = navigator.language || 'en-US';
        const ua = navigator.userAgent;
        return sha256Hex(`${ua}::${lang}::${token}::${t4}::gf2026x`);
    }

    function mergeContentNode(node) {
        if (!node || !node.id) return node;
        const existing = state.contentsById.get(node.id);
        const mergedChildren = {
            ...(existing?.children || {}),
            ...(node.children || {})
        };
        const merged = {
            ...(existing || {}),
            ...node,
            children: mergedChildren
        };
        state.contentsById.set(node.id, merged);
        return merged;
    }

    function recordFailedFile(fileItem, errorMessage) {
        const time = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
        const existingIdx = state.failedLog.findIndex((entry) => entry.id === fileItem.id);
        const entry = {
            id: fileItem.id,
            relPath: fileItem.relPath,
            error: errorMessage,
            time
        };
        if (existingIdx >= 0) {
            state.failedLog[existingIdx] = entry;
        } else {
            state.failedLog.push(entry);
        }
        renderFailedLog();
    }

    function removeFailedLogEntry(fileId) {
        const next = state.failedLog.filter((entry) => entry.id !== fileId);
        if (next.length !== state.failedLog.length) {
            state.failedLog = next;
            renderFailedLog();
        }
    }

    // =========================================================================
    // Network Hooks (Capture Gofile API responses passively)
    // =========================================================================
    function handleCapturedApiPayload(url, reqHeaders, json) {
        if (!json || json.status !== 'ok' || !json.data) return;

        if (reqHeaders) {
            const auth = reqHeaders['authorization'] || reqHeaders['Authorization'];
            if (auth && auth.startsWith('Bearer ')) {
                state.accountToken = auth.slice(7).trim();
            }
            const wt = reqHeaders['x-website-token'] || reqHeaders['X-Website-Token'];
            if (wt) {
                state.websiteToken = wt.trim();
            }
        }

        try {
            const u = new URL(url, location.origin);
            const pw = u.searchParams.get('password');
            if (pw) state.passwordHash = pw;
        } catch (_) {}

        const node = json.data;
        if (!node || typeof node !== 'object') return;

        if (url.includes('api.gofile.io/contents/')) {
            mergeContentNode(node);

            const currentId = extractContentIdFromUrl(location.href);
            if (currentId && (node.code === currentId || node.id === currentId || !state.rootFolderName)) {
                state.rootContentId = currentId;
                if (node.name) {
                    state.rootFolderName = sanitizeSegment(node.name, currentId);
                }
                rebuildFileListFromCache();
            }

            const meta = json.metadata || {};
            if ((meta.hasNextPage === true || Number(meta.totalPages) > 1) && node.id && !state.fullyPagedIds.has(node.id)) {
                setTimeout(() => {
                    if (!state.isScanning && !state.fullyPagedIds.has(node.id)) {
                        scanAllFolders();
                    }
                }, 200);
            }
        }
    }

    function normalizeHeaders(headersInit) {
        const out = {};
        if (!headersInit) return out;
        if (headersInit instanceof Headers) {
            headersInit.forEach((v, k) => {
                out[k] = v;
            });
        } else if (Array.isArray(headersInit)) {
            for (const [k, v] of headersInit) out[k] = v;
        } else if (typeof headersInit === 'object') {
            Object.assign(out, headersInit);
        }
        return out;
    }

    const origFetch = pageWindow.fetch.bind(pageWindow);
    pageWindow.fetch = async function (...args) {
        const response = await origFetch(...args);
        try {
            const req = args[0];
            const init = args[1] || {};
            const url = typeof req === 'string' ? req : (req?.url || '');
            if (url.includes('api.gofile.io/')) {
                const headers = normalizeHeaders(init.headers || req?.headers);
                response.clone().json().then((json) => {
                    handleCapturedApiPayload(url, headers, json);
                }).catch(() => {});
            }
        } catch (_) {}
        return response;
    };

    const origXhrOpen = pageWindow.XMLHttpRequest.prototype.open;
    const origXhrSetHeader = pageWindow.XMLHttpRequest.prototype.setRequestHeader;
    const origXhrSend = pageWindow.XMLHttpRequest.prototype.send;

    pageWindow.XMLHttpRequest.prototype.open = function (method, url, ...rest) {
        this._gfUrl = String(url || '');
        this._gfHeaders = {};
        return origXhrOpen.call(this, method, url, ...rest);
    };

    pageWindow.XMLHttpRequest.prototype.setRequestHeader = function (k, v) {
        if (this._gfHeaders) this._gfHeaders[k] = v;
        return origXhrSetHeader.call(this, k, v);
    };

    pageWindow.XMLHttpRequest.prototype.send = function (...args) {
        if (this._gfUrl && this._gfUrl.includes('api.gofile.io/')) {
            this.addEventListener('load', () => {
                try {
                    const json = JSON.parse(this.responseText);
                    handleCapturedApiPayload(this._gfUrl, this._gfHeaders, json);
                } catch (_) {}
            });
        }
        return origXhrSend.apply(this, args);
    };

    // =========================================================================
    // Gofile API Tree Traversal & Multi-Page Pagination
    // =========================================================================
    async function fetchFolderContents(contentId) {
        const token = getAccountToken();
        const wt = await generateWebsiteToken(token);
        const headers = {
            'X-Website-Token': wt,
            'X-BL': navigator.language || 'en-US'
        };
        if (token) {
            headers['Authorization'] = `Bearer ${token}`;
        }

        let combinedNode = null;
        let page = 1;
        const maxPages = 200;

        while (page <= maxPages) {
            const params = new URLSearchParams({
                contentFilter: '',
                page: String(page),
                pageSize: '1000',
                sortField: 'name',
                sortDirection: '1'
            });
            if (state.passwordHash) {
                params.set('password', state.passwordHash);
            }

            const resp = await origFetch(`https://api.gofile.io/contents/${encodeURIComponent(contentId)}?${params.toString()}`, {
                method: 'GET',
                headers,
                credentials: 'include'
            });
            const json = await resp.json();
            if (!json || json.status !== 'ok' || !json.data) {
                throw new Error(json?.status || `HTTP ${resp.status}`);
            }

            combinedNode = mergeContentNode(json.data);

            const meta = json.metadata || {};
            const pageCount = Object.keys(json.data.children || {}).length;
            const hasMore = meta.hasNextPage === true || (Number(meta.totalPages) > page);
            if (!hasMore || pageCount === 0) {
                break;
            }
            page++;
        }

        if (combinedNode?.id) {
            state.fullyPagedIds.add(combinedNode.id);
        }
        return combinedNode;
    }

    function collectFilesRecursive(node, folderPath, out, visited = new Set()) {
        if (!node || !node.children) return;
        const children = Object.values(node.children);
        for (const child of children) {
            if (!child) continue;
            if (child.type === 'file' && child.link) {
                const fileName = sanitizeSegment(child.name, `file_${child.id}`);
                const serverBusy = Boolean(child.overloaded);
                out.push({
                    id: child.id,
                    name: fileName,
                    rawName: child.name,
                    size: Number(child.size) || 0,
                    link: child.link,
                    serverBusy,
                    folderPath,
                    relPath: `${folderPath}/${fileName}`,
                    status: 'ready', // ready | queued | downloading | done | skipped | error
                    progress: 0,
                    error: '',
                    selected: !(serverBusy && state.skipServerBusy),
                    handle: null
                });
            } else if (child.type === 'folder' && state.includeSubfolders) {
                if (visited.has(child.id)) continue;
                visited.add(child.id);
                const subName = sanitizeSegment(child.name, child.id);
                const subNode = state.contentsById.get(child.id) || child;
                collectFilesRecursive(subNode, `${folderPath}/${subName}`, out, visited);
            }
        }
    }

    function mergeFileStates(nextFiles) {
        const prevById = new Map(state.files.map((f) => [f.id, f]));
        state.files = nextFiles.map((f) => {
            const prev = prevById.get(f.id);
            if (!prev) return f;
            return {
                ...f,
                selected: prev.selected,
                status: prev.status === 'ready' ? 'ready' : prev.status,
                progress: prev.progress,
                error: prev.error,
                handle: prev.handle
            };
        });
    }

    function rebuildFileListFromCache() {
        const rootId = state.rootContentId || extractContentIdFromUrl(location.href);
        let rootNode = null;
        for (const node of state.contentsById.values()) {
            if (node.code === rootId || node.id === rootId) {
                rootNode = node;
                break;
            }
        }
        if (!rootNode) return;

        const folderName = sanitizeSegment(rootNode.name || getDomFolderName() || rootId, rootId);
        state.rootFolderName = folderName;

        const collected = [];
        collectFilesRecursive(rootNode, folderName, collected, new Set([rootNode.id]));
        mergeFileStates(collected);
        renderUI();
    }

    async function scanAllFolders() {
        if (state.isScanning) return;
        state.isScanning = true;
        state.lastErrorBanner = '';
        renderUI();

        try {
            const rootId = extractContentIdFromUrl(location.href);
            if (!rootId) throw new Error('Could not detect Gofile folder ID from URL.');
            state.rootContentId = rootId;

            const rootNode = await fetchFolderContents(rootId);
            const folderName = sanitizeSegment(rootNode.name || getDomFolderName() || rootId, rootId);
            state.rootFolderName = folderName;

            if (state.includeSubfolders) {
                const queue = [rootNode];
                const seen = new Set([rootNode.id]);
                while (queue.length > 0) {
                    const current = queue.shift();
                    if (!current?.children) continue;
                    for (const child of Object.values(current.children)) {
                        if (child?.type === 'folder' && !seen.has(child.id)) {
                            seen.add(child.id);
                            try {
                                const subData = await fetchFolderContents(child.id);
                                queue.push(subData);
                            } catch (err) {
                                console.warn('[Gofile Folder Downloader] Subfolder scan failed:', child.name, err);
                            }
                        }
                    }
                }
            }

            rebuildFileListFromCache();
        } catch (err) {
            state.lastErrorBanner = `Failed to load folder contents: ${err?.message || err}`;
        } finally {
            state.isScanning = false;
            renderUI();
        }
    }

    function getDomFolderName() {
        const selectors = [
            '#contentId-folderName',
            '.contentName',
            '[data-testid="folder-name"]',
            'h2',
            'h1'
        ];
        for (const sel of selectors) {
            const el = document.querySelector(sel);
            const txt = el?.textContent?.trim();
            if (txt && txt.length < 180 && !/^gofile$/i.test(txt)) {
                return txt;
            }
        }
        return '';
    }

    // =========================================================================
    // Download Engine (GM_download into <Downloads>/<FolderName>/<FileName>)
    // =========================================================================
    // =========================================================================
    // Silent Direct-to-Disk Helpers (File System Access API + GM_xmlhttpRequest)
    // =========================================================================
    async function ensureSilentDirectory() {
        if (typeof pageWindow.showDirectoryPicker !== 'function' && typeof window.showDirectoryPicker !== 'function') {
            throw new Error('Silent mode requires a Chromium browser with File System Access API (showDirectoryPicker).');
        }
        if (!state.silentDirHandle) {
            const picker = window.showDirectoryPicker || pageWindow.showDirectoryPicker;
            state.silentDirHandle = await picker({
                id: 'gofile-downloads',
                mode: 'readwrite',
                startIn: 'downloads'
            });
        }
        return state.silentDirHandle;
    }

    async function getNestedDirHandle(rootDir, folderPath) {
        let current = rootDir;
        const segments = String(folderPath || '').split('/').filter(Boolean);
        for (const seg of segments) {
            current = await current.getDirectoryHandle(seg, { create: true });
        }
        return current;
    }

    async function getUniqueFileHandle(dirHandle, filename) {
        const dotIdx = filename.lastIndexOf('.');
        const stem = dotIdx > 0 ? filename.slice(0, dotIdx) : filename;
        const ext = dotIdx > 0 ? filename.slice(dotIdx) : '';
        let candidate = filename;
        for (let counter = 1; counter < 1000; counter++) {
            try {
                await dirHandle.getFileHandle(candidate, { create: false });
                candidate = `${stem} (${counter})${ext}`;
            } catch (err) {
                if (err?.name === 'NotFoundError') {
                    return dirHandle.getFileHandle(candidate, { create: true });
                }
                throw err;
            }
        }
        return dirHandle.getFileHandle(candidate, { create: true });
    }

    function downloadSingleFileSilent(fileItem) {
        return new Promise((resolve) => {
            fileItem.status = 'downloading';
            fileItem.progress = 0;
            fileItem.error = '';
            renderRow(fileItem);
            updateSummary();

            ensureSilentDirectory()
                .then((rootDir) => getNestedDirHandle(rootDir, fileItem.folderPath))
                .then((targetDir) => {
                    const req = GM_xmlhttpRequest({
                        method: 'GET',
                        url: fileItem.link,
                        responseType: 'blob',
                        timeout: 0,
                        onprogress: (ev) => {
                            if (ev && ev.total > 0) {
                                fileItem.progress = Math.min(100, Math.round((ev.loaded / ev.total) * 100));
                                renderRow(fileItem);
                            }
                        },
                        onload: async (resp) => {
                            try {
                                if (resp.status < 200 || resp.status >= 300 || !resp.response) {
                                    throw new Error(`HTTP ${resp.status || 'error'}`);
                                }
                                const fileHandle = await getUniqueFileHandle(targetDir, fileItem.name);
                                const writable = await fileHandle.createWritable();
                                await writable.write(resp.response);
                                await writable.close();

                                fileItem.status = 'done';
                                fileItem.progress = 100;
                                fileItem.error = '';
                                fileItem.handle = null;
                                removeFailedLogEntry(fileItem.id);
                                renderRow(fileItem);
                                renderControls();
                                updateSummary();
                                resolve(true);
                            } catch (err) {
                                const msg = err?.message || 'Disk write failed';
                                fileItem.status = 'error';
                                fileItem.error = msg;
                                fileItem.handle = null;
                                recordFailedFile(fileItem, msg);
                                renderRow(fileItem);
                                renderControls();
                                updateSummary();
                                resolve(false);
                            }
                        },
                        onerror: (err) => {
                            const reason = err?.error || err?.statusText || 'Network error';
                            const msg = fileItem.serverBusy ? `Server busy / unavailable (${reason})` : `Silent download error: ${reason}`;
                            fileItem.status = 'error';
                            fileItem.error = msg;
                            fileItem.handle = null;
                            recordFailedFile(fileItem, msg);
                            renderRow(fileItem);
                            renderControls();
                            updateSummary();
                            resolve(false);
                        },
                        ontimeout: () => {
                            const msg = fileItem.serverBusy ? 'Server busy (timed out)' : 'Silent download timed out.';
                            fileItem.status = 'error';
                            fileItem.error = msg;
                            fileItem.handle = null;
                            recordFailedFile(fileItem, msg);
                            renderRow(fileItem);
                            renderControls();
                            updateSummary();
                            resolve(false);
                        }
                    });
                    fileItem.handle = req || null;
                })
                .catch((err) => {
                    const msg = err?.message || 'Silent mode folder access failed.';
                    fileItem.status = 'error';
                    fileItem.error = msg;
                    fileItem.handle = null;
                    recordFailedFile(fileItem, msg);
                    state.lastErrorBanner = msg;
                    renderBanner();
                    renderRow(fileItem);
                    renderControls();
                    updateSummary();
                    resolve(false);
                });
        });
    }

    function downloadSingleFile(fileItem) {
        if (state.silentMode) {
            return downloadSingleFileSilent(fileItem);
        }
        return new Promise((resolve) => {
            fileItem.status = 'downloading';
            fileItem.progress = 0;
            fileItem.error = '';
            renderRow(fileItem);
            updateSummary();

            const targetPath = fileItem.relPath;
            try {
                const handle = GM_download({
                    url: fileItem.link,
                    name: targetPath,
                    saveAs: false,
                    conflictAction: 'uniquify',
                    onprogress: (ev) => {
                        if (ev && ev.total > 0) {
                            fileItem.progress = Math.min(100, Math.round((ev.loaded / ev.total) * 100));
                            renderRow(fileItem);
                        }
                    },
                    onload: () => {
                        fileItem.status = 'done';
                        fileItem.progress = 100;
                        fileItem.error = '';
                        fileItem.handle = null;
                        removeFailedLogEntry(fileItem.id);
                        renderRow(fileItem);
                        renderControls();
                        updateSummary();
                        resolve(true);
                    },
                    onerror: (err) => {
                        const reason = err?.error || err?.message || 'Download failed';
                        const msg = fileItem.serverBusy
                            ? `Server busy / unavailable (${reason})`
                            : mapGmDownloadError(reason);
                        fileItem.status = 'error';
                        fileItem.error = msg;
                        fileItem.handle = null;
                        recordFailedFile(fileItem, msg);
                        if (reason === 'not_enabled' || reason === 'not_whitelisted' || reason === 'not_permitted' || reason === 'not_supported') {
                            state.lastErrorBanner = msg;
                            renderBanner();
                        }
                        renderRow(fileItem);
                        renderControls();
                        updateSummary();
                        resolve(false);
                    },
                    ontimeout: () => {
                        const msg = fileItem.serverBusy ? 'Server busy (timed out)' : 'Download timed out.';
                        fileItem.status = 'error';
                        fileItem.error = msg;
                        fileItem.handle = null;
                        recordFailedFile(fileItem, msg);
                        renderRow(fileItem);
                        renderControls();
                        updateSummary();
                        resolve(false);
                    }
                });
                fileItem.handle = handle || null;
            } catch (err) {
                const msg = err?.message || 'GM_download threw an error.';
                fileItem.status = 'error';
                fileItem.error = msg;
                recordFailedFile(fileItem, msg);
                renderRow(fileItem);
                renderControls();
                updateSummary();
                resolve(false);
            }
        });
    }

    function mapGmDownloadError(reason) {
        switch (reason) {
            case 'not_enabled':
                return 'Tampermonkey downloads are disabled. Enable them in Tampermonkey Settings.';
            case 'not_whitelisted':
                return 'File extension is not whitelisted in Tampermonkey Settings (set Download Whitelist to * or add this extension).';
            case 'not_permitted':
                return 'Tampermonkey lacks the "downloads" permission. Grant it in Tampermonkey Settings.';
            case 'not_supported':
                return 'Browser API download mode is required in Tampermonkey Settings (Config Mode: Advanced → Downloads BETA → Download Mode: Browser API).';
            default:
                return `Download error: ${reason}`;
        }
    }

    async function startMassDownload() {
        if (state.silentMode && !state.silentDirHandle) {
            try {
                await ensureSilentDirectory();
            } catch (err) {
                state.lastErrorBanner = err?.message || 'Folder selection cancelled.';
                renderBanner();
                return;
            }
        }
        if (state.files.length === 0) {
            await scanAllFolders();
        }
        const targets = state.files.filter((f) => {
            if (!f.selected || f.status === 'done' || f.status === 'downloading') return false;
            if (f.serverBusy && state.skipServerBusy) {
                f.status = 'skipped';
                return false;
            }
            return true;
        });
        if (targets.length === 0) {
            renderUI();
            return;
        }

        for (const f of targets) {
            f.status = 'queued';
            f.error = '';
        }
        state.isDownloading = true;
        state.isPaused = false;
        renderUI();

        processDownloadQueue();
    }

    async function retryFailedDownloads() {
        if (state.silentMode && !state.silentDirHandle) {
            try {
                await ensureSilentDirectory();
            } catch (err) {
                state.lastErrorBanner = err?.message || 'Folder selection cancelled.';
                renderBanner();
                return;
            }
        }
        const failedTargets = state.files.filter((f) => f.status === 'error');
        if (failedTargets.length === 0) return;

        for (const f of failedTargets) {
            f.status = 'queued';
            f.progress = 0;
            f.error = '';
        }
        state.isDownloading = true;
        state.isPaused = false;
        renderUI();
        processDownloadQueue();
    }

    function processDownloadQueue() {
        while (!state.isPaused && state.activeDownloads < state.concurrency) {
            const next = state.files.find((f) => f.status === 'queued');
            if (!next) break;

            if (next.serverBusy && state.skipServerBusy) {
                next.status = 'skipped';
                renderRow(next);
                continue;
            }

            state.activeDownloads++;
            downloadSingleFile(next).finally(() => {
                state.activeDownloads = Math.max(0, state.activeDownloads - 1);
                if (!state.isPaused) {
                    processDownloadQueue();
                }
                checkQueueFinished();
            });
        }
        checkQueueFinished();
    }

    function checkQueueFinished() {
        const anyPending = state.files.some((f) => f.status === 'queued' || f.status === 'downloading');
        if (!anyPending && state.activeDownloads === 0) {
            state.isDownloading = false;
            state.isPaused = false;
            renderControls();
            updateSummary();
        }
    }

    function togglePause() {
        if (!state.isDownloading) return;
        state.isPaused = !state.isPaused;
        renderControls();
        if (!state.isPaused) {
            processDownloadQueue();
        }
    }

    function cancelAllDownloads() {
        state.isPaused = true;
        state.isDownloading = false;
        for (const f of state.files) {
            if (f.status === 'queued') {
                f.status = 'ready';
            } else if (f.status === 'downloading') {
                try {
                    f.handle?.abort?.();
                } catch (_) {}
                f.handle = null;
                f.status = 'ready';
                f.progress = 0;
            }
        }
        state.activeDownloads = 0;
        renderUI();
    }

    // =========================================================================
    // Intercept Individual File Download Clicks on Gofile Page
    // =========================================================================
    function findMatchingFileFromElement(target) {
        if (!target || state.files.length === 0) return null;

        const btn = target.closest('button, a');
        if (!btn) return null;

        if (uiRefs.root && uiRefs.root.contains(btn)) return null;

        const text = (btn.textContent || '').trim().toLowerCase();
        const aria = (btn.getAttribute('aria-label') || '').trim().toLowerCase();
        const title = (btn.getAttribute('title') || '').trim().toLowerCase();
        const href = btn.getAttribute('href') || '';

        const looksLikeDownload =
            text === 'download' ||
            text.includes('download') ||
            aria.includes('download') ||
            title.includes('download') ||
            href.includes('.gofile.io/download/');

        if (!looksLikeDownload) return null;

        if (href) {
            const byLink = state.files.find((f) => f.link === href);
            if (byLink) return byLink;
        }

        let container = btn.closest('[data-id], [data-content-id], tr, .item_row, .content_item, div');
        for (let depth = 0; container && depth < 6; depth++) {
            const dataId = container.getAttribute('data-id') || container.getAttribute('data-content-id');
            if (dataId) {
                const byId = state.files.find((f) => f.id === dataId);
                if (byId) return byId;
            }
            const rowText = container.textContent || '';
            const byName = state.files.find((f) => rowText.includes(f.rawName) || rowText.includes(f.name));
            if (byName) return byName;

            container = container.parentElement;
        }

        return null;
    }

    document.addEventListener('click', (ev) => {
        if (!state.interceptIndividual) return;
        const matchedFile = findMatchingFileFromElement(ev.target);
        if (!matchedFile) return;

        ev.preventDefault();
        ev.stopPropagation();
        ev.stopImmediatePropagation();

        downloadSingleFile(matchedFile);
    }, true);

    // =========================================================================
    // UI Injection & Rendering
    // =========================================================================
    function injectStyles() {
        const css = `
            #gf-dl-panel {
                position: fixed;
                right: 16px;
                bottom: 16px;
                width: 410px;
                max-width: calc(100vw - 32px);
                background: #141824;
                color: #e6ebf5;
                border: 1px solid #2b344d;
                border-radius: 12px;
                box-shadow: 0 14px 36px rgba(0, 0, 0, 0.45);
                font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
                font-size: 13px;
                z-index: 2147483647;
                overflow: hidden;
            }
            #gf-dl-header {
                display: flex;
                align-items: center;
                justify-content: space-between;
                padding: 10px 14px;
                background: #1c2233;
                border-bottom: 1px solid #2b344d;
                cursor: pointer;
                user-select: none;
            }
            #gf-dl-title {
                font-weight: 600;
                font-size: 13px;
                display: flex;
                align-items: center;
                gap: 8px;
                overflow: hidden;
                text-overflow: ellipsis;
                white-space: nowrap;
            }
            #gf-dl-badge {
                background: #2f6feb;
                color: #fff;
                border-radius: 999px;
                padding: 1px 7px;
                font-size: 11px;
                font-weight: 600;
            }
            #gf-dl-body {
                padding: 12px 14px;
                display: flex;
                flex-direction: column;
                gap: 10px;
                max-height: calc(100vh - 80px);
                overflow-y: auto;
            }
            #gf-dl-body.collapsed {
                display: none;
            }
            .gf-row {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 8px;
                flex-wrap: wrap;
            }
            .gf-btn {
                border: 1px solid #35405e;
                background: #232b40;
                color: #e6ebf5;
                border-radius: 7px;
                padding: 6px 10px;
                font-size: 12px;
                font-weight: 600;
                cursor: pointer;
                transition: background 0.15s ease;
            }
            .gf-btn:hover:not(:disabled) {
                background: #2e3854;
            }
            .gf-btn:disabled {
                opacity: 0.45;
                cursor: not-allowed;
            }
            .gf-btn-primary {
                background: #2f6feb;
                border-color: #2f6feb;
                color: #fff;
            }
            .gf-btn-primary:hover:not(:disabled) {
                background: #3b7bff;
            }
            .gf-btn-warn {
                background: #9e5f11;
                border-color: #c2781c;
                color: #fff;
            }
            .gf-btn-warn:hover:not(:disabled) {
                background: #b56e16;
            }
            .gf-btn-danger {
                background: #8b2635;
                border-color: #a63243;
                color: #fff;
            }
            #gf-dl-banner {
                background: #3a1f24;
                border: 1px solid #8a323e;
                color: #ffd5da;
                border-radius: 7px;
                padding: 8px 10px;
                font-size: 11.5px;
                line-height: 1.4;
                display: none;
            }
            #gf-dl-list {
                max-height: 200px;
                overflow-y: auto;
                border: 1px solid #262e45;
                border-radius: 8px;
                background: #0f131d;
            }
            .gf-file-row {
                display: flex;
                align-items: center;
                gap: 8px;
                padding: 7px 10px;
                border-bottom: 1px solid #1c2233;
            }
            .gf-file-row:last-child {
                border-bottom: none;
            }
            .gf-file-info {
                flex: 1;
                min-width: 0;
            }
            .gf-file-name {
                font-size: 12px;
                white-space: nowrap;
                overflow: hidden;
                text-overflow: ellipsis;
            }
            .gf-busy-pill {
                display: inline-block;
                background: #5c3a10;
                color: #ffbe5c;
                border: 1px solid #8a5718;
                border-radius: 4px;
                padding: 0 5px;
                font-size: 10px;
                font-weight: 600;
                margin-left: 6px;
            }
            .gf-file-meta {
                font-size: 11px;
                color: #95a2c2;
                display: flex;
                justify-content: space-between;
                margin-top: 2px;
                gap: 6px;
            }
            .gf-progress-track {
                height: 4px;
                background: #22293d;
                border-radius: 2px;
                margin-top: 4px;
                overflow: hidden;
            }
            .gf-progress-bar {
                height: 100%;
                background: #3fb950;
                width: 0%;
                transition: width 0.15s linear;
            }
            #gf-dl-failed-box {
                display: none;
                border: 1px solid #7d2d39;
                background: #221318;
                border-radius: 8px;
                padding: 8px 10px;
            }
            #gf-dl-failed-list {
                max-height: 100px;
                overflow-y: auto;
                margin-top: 6px;
                display: flex;
                flex-direction: column;
                gap: 4px;
                font-size: 11px;
                color: #f8b4bc;
            }
            .gf-settings {
                display: flex;
                flex-direction: column;
                gap: 6px;
                font-size: 11.5px;
                color: #aeb8d4;
                border-top: 1px solid #232b40;
                padding-top: 8px;
            }
            .gf-settings label {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 8px;
                cursor: pointer;
            }
            .gf-tip {
                font-size: 11px;
                color: #8290b5;
                line-height: 1.35;
            }
        `;
        if (typeof GM_addStyle === 'function') {
            GM_addStyle(css);
        } else {
            const style = document.createElement('style');
            style.textContent = css;
            (document.head || document.documentElement).appendChild(style);
        }
    }

    function buildUI() {
        if (uiRefs.root || !document.body) return;
        injectStyles();

        const panel = document.createElement('div');
        panel.id = 'gf-dl-panel';
        panel.innerHTML = `
            <div id="gf-dl-header">
                <div id="gf-dl-title">
                    <span>📁 Gofile Folder DL</span>
                    <span id="gf-dl-badge">0</span>
                </div>
                <span id="gf-dl-toggle">${state.collapsed ? '▲' : '▼'}</span>
            </div>
            <div id="gf-dl-body" class="${state.collapsed ? 'collapsed' : ''}">
                <div class="gf-row">
                    <div style="min-width:0;flex:1;">
                        <div style="font-size:11px;color:#8e9bb8;">Save to Downloads subfolder:</div>
                        <div id="gf-dl-folder" style="font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">Detecting folder...</div>
                        <div id="gf-dl-folder-size" style="font-size:11.5px;color:#66d98e;font-weight:600;margin-top:2px;">Total folder size: 0 B</div>
                    </div>
                    <button id="gf-dl-refresh" class="gf-btn" title="Rescan Gofile folder & all pages">↻ Scan</button>
                </div>

                <div id="gf-dl-banner"></div>

                <div>
                    <div id="gf-dl-progress-stats" style="font-size:11.5px;color:#b8c4e0;">0 completed · 0 failed · 0 pending</div>
                    <div class="gf-progress-track" style="height:5px;margin-top:5px;">
                        <div id="gf-dl-overall-bar" class="gf-progress-bar"></div>
                    </div>
                </div>

                <div class="gf-row">
                    <label style="display:flex;align-items:center;gap:6px;cursor:pointer;font-size:12px;">
                        <input type="checkbox" id="gf-dl-chk-all" checked />
                        <span id="gf-dl-summary">0 files</span>
                    </label>
                    <div style="display:flex;gap:6px;flex-wrap:wrap;">
                        <button id="gf-dl-start" class="gf-btn gf-btn-primary">Download All</button>
                        <button id="gf-dl-retry-failed" class="gf-btn gf-btn-warn" style="display:none;">Retry Failed (0)</button>
                        <button id="gf-dl-pause" class="gf-btn" disabled>Pause</button>
                        <button id="gf-dl-cancel" class="gf-btn gf-btn-danger" disabled>Cancel</button>
                    </div>
                </div>

                <div id="gf-dl-list"></div>

                <div id="gf-dl-failed-box">
                    <div class="gf-row">
                        <strong style="font-size:11.5px;color:#ffd5da;">Failed Downloads Log</strong>
                        <button id="gf-dl-clear-log" class="gf-btn" style="padding:2px 7px;font-size:11px;">Clear</button>
                    </div>
                    <div id="gf-dl-failed-list"></div>
                </div>

                <div class="gf-settings">
                    <label>
                        <span>Intercept individual Download buttons</span>
                        <input type="checkbox" id="gf-dl-intercept" ${state.interceptIndividual ? 'checked' : ''} />
                    </label>
                    <label>
                        <span>Include nested subfolders</span>
                        <input type="checkbox" id="gf-dl-subfolders" ${state.includeSubfolders ? 'checked' : ''} />
                    </label>
                    <label>
                        <span>Skip "Server busy" files</span>
                        <input type="checkbox" id="gf-dl-skip-busy" ${state.skipServerBusy ? 'checked' : ''} />
                    </label>
                    <label>
                        <span>Silent mode (no download popup)</span>
                        <input type="checkbox" id="gf-dl-silent" ${state.silentMode ? 'checked' : ''} />
                    </label>
                    <label>
                        <span>Max concurrent downloads (1–50)</span>
                        <input type="number" id="gf-dl-concurrency" min="1" max="50" step="1" value="${state.concurrency}" style="width:64px;background:#232b40;color:#e6ebf5;border:1px solid #35405e;border-radius:5px;padding:3px 6px;text-align:right;" />
                    </label>
                </div>
                <div class="gf-tip">
                    Requires Tampermonkey <b>Download Mode: Browser API</b> (Advanced Settings) so files save inside <code>Downloads/&lt;Folder&gt;/</code>.
                </div>
            </div>
        `;

        document.body.appendChild(panel);

        uiRefs.root = panel;
        uiRefs.body = panel.querySelector('#gf-dl-body');
        uiRefs.folderLabel = panel.querySelector('#gf-dl-folder');
        uiRefs.folderSizeLabel = panel.querySelector('#gf-dl-folder-size');
        uiRefs.summaryLabel = panel.querySelector('#gf-dl-summary');
        uiRefs.progressStats = panel.querySelector('#gf-dl-progress-stats');
        uiRefs.overallBar = panel.querySelector('#gf-dl-overall-bar');
        uiRefs.list = panel.querySelector('#gf-dl-list');
        uiRefs.failedBox = panel.querySelector('#gf-dl-failed-box');
        uiRefs.failedList = panel.querySelector('#gf-dl-failed-list');
        uiRefs.banner = panel.querySelector('#gf-dl-banner');
        uiRefs.btnDownloadAll = panel.querySelector('#gf-dl-start');
        uiRefs.btnRetryFailed = panel.querySelector('#gf-dl-retry-failed');
        uiRefs.btnPause = panel.querySelector('#gf-dl-pause');
        uiRefs.btnCancel = panel.querySelector('#gf-dl-cancel');
        uiRefs.btnRefresh = panel.querySelector('#gf-dl-refresh');
        uiRefs.chkAll = panel.querySelector('#gf-dl-chk-all');
        uiRefs.concurrencyInput = panel.querySelector('#gf-dl-concurrency');

        panel.querySelector('#gf-dl-header').addEventListener('click', () => {
            state.collapsed = !state.collapsed;
            GM_setValue('gf_collapsed', state.collapsed);
            uiRefs.body.classList.toggle('collapsed', state.collapsed);
            panel.querySelector('#gf-dl-toggle').textContent = state.collapsed ? '▲' : '▼';
        });

        uiRefs.btnRefresh.addEventListener('click', () => scanAllFolders());
        uiRefs.btnDownloadAll.addEventListener('click', () => startMassDownload());
        uiRefs.btnRetryFailed.addEventListener('click', () => retryFailedDownloads());
        uiRefs.btnPause.addEventListener('click', () => togglePause());
        uiRefs.btnCancel.addEventListener('click', () => cancelAllDownloads());
        panel.querySelector('#gf-dl-clear-log').addEventListener('click', () => {
            state.failedLog = [];
            renderFailedLog();
        });

        uiRefs.chkAll.addEventListener('change', (e) => {
            const checked = e.target.checked;
            for (const f of state.files) f.selected = checked;
            renderUI();
        });

        panel.querySelector('#gf-dl-intercept').addEventListener('change', (e) => {
            state.interceptIndividual = e.target.checked;
            GM_setValue('gf_intercept_individual', state.interceptIndividual);
        });

        panel.querySelector('#gf-dl-subfolders').addEventListener('change', (e) => {
            state.includeSubfolders = e.target.checked;
            GM_setValue('gf_include_subfolders', state.includeSubfolders);
            scanAllFolders();
        });

        panel.querySelector('#gf-dl-silent').addEventListener('change', (e) => {
            state.silentMode = e.target.checked;
            GM_setValue('gf_silent_mode', state.silentMode);
            updateSummary();
        });

        panel.querySelector('#gf-dl-skip-busy').addEventListener('change', (e) => {
            state.skipServerBusy = e.target.checked;
            GM_setValue('gf_skip_server_busy', state.skipServerBusy);
            for (const f of state.files) {
                if (f.serverBusy && f.status === 'ready') {
                    f.selected = !state.skipServerBusy;
                }
            }
            renderUI();
        });

        const applyConcurrency = () => {
            const next = normalizeConcurrency(uiRefs.concurrencyInput.value, state.concurrency);
            uiRefs.concurrencyInput.value = String(next);
            state.concurrency = next;
            GM_setValue('gf_concurrency', next);
            updateSummary();
            if (state.isDownloading && !state.isPaused) {
                processDownloadQueue();
            }
        };
        uiRefs.concurrencyInput.addEventListener('change', applyConcurrency);
        uiRefs.concurrencyInput.addEventListener('input', () => {
            const raw = Math.floor(Number(uiRefs.concurrencyInput.value));
            if (Number.isFinite(raw) && raw >= 1 && raw <= 50) {
                state.concurrency = raw;
                GM_setValue('gf_concurrency', raw);
                updateSummary();
                if (state.isDownloading && !state.isPaused) {
                    processDownloadQueue();
                }
            }
        });

        renderUI();
    }

    function renderBanner() {
        if (!uiRefs.banner) return;
        if (state.lastErrorBanner) {
            uiRefs.banner.style.display = 'block';
            uiRefs.banner.textContent = state.lastErrorBanner;
        } else {
            uiRefs.banner.style.display = 'none';
            uiRefs.banner.textContent = '';
        }
    }

    function renderFailedLog() {
        if (!uiRefs.failedBox || !uiRefs.failedList) return;
        if (state.failedLog.length === 0) {
            uiRefs.failedBox.style.display = 'none';
            uiRefs.failedList.innerHTML = '';
            return;
        }
        uiRefs.failedBox.style.display = 'block';
        uiRefs.failedList.innerHTML = '';
        for (const entry of state.failedLog) {
            const item = document.createElement('div');
            item.textContent = `[${entry.time}] ${entry.relPath} — ${entry.error}`;
            uiRefs.failedList.appendChild(item);
        }
    }

    function updateSummary() {
        if (!uiRefs.root) return;
        const badge = uiRefs.root.querySelector('#gf-dl-badge');
        if (badge) badge.textContent = String(state.files.length);

        const totalFolderBytes = state.files.reduce((acc, f) => acc + f.size, 0);

        if (uiRefs.folderLabel) {
            const baseDir = state.silentMode
                ? (state.silentDirHandle ? `${state.silentDirHandle.name}/` : '<picked folder>/')
                : 'Downloads/';
            uiRefs.folderLabel.textContent = state.rootFolderName
                ? `${baseDir}${state.rootFolderName}/`
                : (state.isScanning ? 'Scanning folder...' : 'Waiting for folder data...');
        }
        if (uiRefs.folderSizeLabel) {
            uiRefs.folderSizeLabel.textContent = `Total folder size: ${formatBytes(totalFolderBytes)} (${state.files.length} files)`;
        }

        const selected = state.files.filter((f) => f.selected);
        const selectedBytes = selected.reduce((acc, f) => acc + f.size, 0);
        const doneCount = state.files.filter((f) => f.status === 'done').length;
        const failedCount = state.files.filter((f) => f.status === 'error').length;
        const pendingCount = state.files.filter((f) => f.status === 'queued' || f.status === 'downloading').length;
        const activeText = state.isDownloading ? ` · ${state.activeDownloads}/${state.concurrency} active` : '';

        if (uiRefs.progressStats) {
            uiRefs.progressStats.textContent = `${doneCount} completed · ${failedCount} failed · ${pendingCount} pending${activeText}`;
        }
        if (uiRefs.overallBar) {
            const totalTargeted = state.files.filter((f) => f.selected || f.status !== 'ready').length || state.files.length;
            const finished = doneCount + failedCount;
            const pct = totalTargeted > 0 ? Math.min(100, Math.round((finished / totalTargeted) * 100)) : 0;
            uiRefs.overallBar.style.width = `${pct}%`;
        }

        if (uiRefs.summaryLabel) {
            uiRefs.summaryLabel.textContent = `${selected.length}/${state.files.length} selected (${formatBytes(selectedBytes)})`;
        }
        if (uiRefs.chkAll) {
            uiRefs.chkAll.checked = state.files.length > 0 && selected.length === state.files.length;
        }
    }

    function renderControls() {
        if (!uiRefs.btnDownloadAll) return;
        const selectedCount = state.files.filter((f) => f.selected && f.status !== 'done').length;
        const failedCount = state.files.filter((f) => f.status === 'error').length;

        uiRefs.btnDownloadAll.disabled = state.isScanning || state.isDownloading || selectedCount === 0;
        uiRefs.btnPause.disabled = !state.isDownloading;
        uiRefs.btnPause.textContent = state.isPaused ? 'Resume' : 'Pause';
        uiRefs.btnCancel.disabled = !state.isDownloading;
        uiRefs.btnRefresh.disabled = state.isScanning;

        if (uiRefs.btnRetryFailed) {
            uiRefs.btnRetryFailed.style.display = failedCount > 0 ? 'inline-block' : 'none';
            uiRefs.btnRetryFailed.disabled = state.isDownloading;
            uiRefs.btnRetryFailed.textContent = `Retry Failed (${failedCount})`;
        }
    }

    function renderRow(fileItem) {
        if (!uiRefs.list) return;
        const row = uiRefs.list.querySelector(`[data-gf-id="${CSS.escape(fileItem.id)}"]`);
        if (!row) return;

        const statusEl = row.querySelector('.gf-file-status');
        const barEl = row.querySelector('.gf-progress-bar');

        if (statusEl) {
            if (fileItem.status === 'downloading') statusEl.textContent = `${fileItem.progress}%`;
            else if (fileItem.status === 'queued') statusEl.textContent = 'Queued';
            else if (fileItem.status === 'done') statusEl.textContent = '✓ Done';
            else if (fileItem.status === 'skipped') statusEl.textContent = 'Skipped (Busy)';
            else if (fileItem.status === 'error') statusEl.textContent = fileItem.error ? `⚠ ${fileItem.error}` : '⚠ Error';
            else statusEl.textContent = fileItem.serverBusy ? 'Server busy (will try direct)' : 'Ready';
        }
        if (barEl) {
            barEl.style.width = `${fileItem.progress}%`;
            barEl.style.background = fileItem.status === 'error' ? '#f85149' : '#3fb950';
        }
    }

    function renderUI() {
        if (!uiRefs.root) return;
        renderBanner();
        renderFailedLog();
        updateSummary();
        renderControls();

        if (!uiRefs.list) return;
        if (state.files.length === 0) {
            uiRefs.list.innerHTML = '';
            const empty = document.createElement('div');
            empty.style.cssText = 'padding:14px;text-align:center;color:#8290b5;';
            empty.textContent = state.isScanning
                ? 'Scanning Gofile folder...'
                : 'No files detected yet. Click Scan if the page has finished loading.';
            uiRefs.list.appendChild(empty);
            return;
        }

        uiRefs.list.innerHTML = '';
        for (const fileItem of state.files) {
            const row = document.createElement('div');
            row.className = 'gf-file-row';
            row.setAttribute('data-gf-id', fileItem.id);

            const chk = document.createElement('input');
            chk.type = 'checkbox';
            chk.checked = fileItem.selected;
            chk.addEventListener('change', () => {
                fileItem.selected = chk.checked;
                updateSummary();
                renderControls();
            });

            const info = document.createElement('div');
            info.className = 'gf-file-info';

            const nameEl = document.createElement('div');
            nameEl.className = 'gf-file-name';
            nameEl.textContent = fileItem.relPath;
            nameEl.title = fileItem.relPath;
            if (fileItem.serverBusy) {
                const pill = document.createElement('span');
                pill.className = 'gf-busy-pill';
                pill.textContent = 'Server busy';
                nameEl.appendChild(pill);
            }

            const metaEl = document.createElement('div');
            metaEl.className = 'gf-file-meta';
            const sizeSpan = document.createElement('span');
            sizeSpan.textContent = formatBytes(fileItem.size);
            const statusSpan = document.createElement('span');
            statusSpan.className = 'gf-file-status';
            metaEl.appendChild(sizeSpan);
            metaEl.appendChild(statusSpan);

            const track = document.createElement('div');
            track.className = 'gf-progress-track';
            const bar = document.createElement('div');
            bar.className = 'gf-progress-bar';
            track.appendChild(bar);

            info.appendChild(nameEl);
            info.appendChild(metaEl);
            info.appendChild(track);

            const dlBtn = document.createElement('button');
            dlBtn.className = 'gf-btn';
            dlBtn.style.padding = '3px 7px';
            dlBtn.textContent = '↓';
            dlBtn.title = `Download to Downloads/${fileItem.relPath}`;
            dlBtn.addEventListener('click', () => downloadSingleFile(fileItem));

            row.appendChild(chk);
            row.appendChild(info);
            row.appendChild(dlBtn);
            uiRefs.list.appendChild(row);
            renderRow(fileItem);
        }
    }

    // =========================================================================
    // SPA Navigation & Boot
    // =========================================================================
    function watchUrlChanges() {
        let lastUrl = location.href;
        setInterval(() => {
            if (location.href !== lastUrl) {
                lastUrl = location.href;
                const nextId = extractContentIdFromUrl(lastUrl);
                if (nextId && nextId !== state.rootContentId) {
                    state.rootContentId = nextId;
                    state.rootFolderName = '';
                    state.files = [];
                    state.failedLog = [];
                    state.fullyPagedIds.clear();
                    renderUI();
                    setTimeout(scanAllFolders, 800);
                }
            }
        }, 750);
    }

    function boot() {
        buildUI();
        watchUrlChanges();
        setTimeout(() => {
            if (state.files.length === 0) {
                scanAllFolders();
            }
        }, 1800);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot);
    } else {
        boot();
    }
})();
