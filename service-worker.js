/**
 * service-worker.js
 * -----------------------------------------------------------------------
 * One worker for the whole shell scope:
 *   1. cache the CAS shell so the launcher can cold-start offline,
 *   2. serve browser-native app routes directly from the user's CAS folder,
 *   3. stamp COOP/COEP headers onto same-origin responses.
 * -----------------------------------------------------------------------
 */

const SHELL_CACHE_NAME = "cas-shell-v24";
const DOWNLOAD_CACHE_NAME = "cas-install-downloads-v1";
const FS_DB_NAME = "cas-fs-handles";
const FS_DB_STORE = "handles";
const FS_DB_KEY = "casf-root";
const RESERVED_APP_IDS = new Set(["assets", "localstorage", "runtime", "storage"]);
const DOWNLOAD_CHUNK_SIZE = 16 * 1024 * 1024;
const MAX_NON_RESUMABLE_DOWNLOAD = 64 * 1024 * 1024;
const DOWNLOAD_RETRIES = 3;
const BASE_PATH = new URL("./", self.location.href).pathname.replace(/\/$/, "");
const SHELL_URL = `${BASE_PATH}/index.html`;
const APP_URL_PREFIX = `${BASE_PATH}/apps`;
const backgroundDownloads = new Map();
let appStorageRootPromise;
const SHELL_ASSETS = [
  "index.html",
  "src/app.js",
  "src/launcher.js",
  "src/files-app.js",
  "src/camera-app.js",
  "src/install-jobs.js",
  "src/uninstall.js",
  "src/shell.js",
  "src/fs-manager.js",
  "src/hpk-installer.js",
  "src/plugin-installer.js",
  "src/permissions.js",
  "src/bw-manager.js",
  "src/settings-app.js",
  "src/app-registry-events.js",
  "src/pending-launch.js",
  "src/offline-runtime.js",
  "src/zip-reader.js",
  "src/cas-perms-client.js",
  "src/cas-perms-bridge.js",
  "src/storage-sync.js",
  "src/update-checker.js",
  "src/coi-serviceworker.js",
  "styles/theme.css",
  "styles/m3-theme.css",
  "icons/CAS-96.png",
  "icons/CAS-192.png",
  "icons/CAS-512.png",
  "icons/Hpk-96.png",
  "icons/apps/settings.png",
  "icons/apps/store.png",
  "store/index.html",
  "store/style.css",
  "store/src/store.js",
  "store/sw.js",
  "store/apps.json",
  "store/manifest.json",
  "store/store-icon.svg",
].map((path) => `${BASE_PATH}/${path}`);

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE_NAME)
      .then((cache) => cache.addAll(SHELL_ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((name) => !shouldKeepCache(name))
            .map((name) => caches.delete(name))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;

  if (event.request.method === "GET" || event.request.method === "HEAD") {
    event.respondWith(routeRequest(event.request, event.clientId));
    return;
  }

  event.respondWith(withCoiHeaders(event.request));
});

self.addEventListener("message", (event) => {
  const type = event.data?.type;
  if (type === "cas:pause-background-download" || type === "cas:delete-background-download") {
    const jobId = event.data.jobId;
    const port = event.ports[0];
    if (!/^[a-zA-Z0-9-]{1,80}$/.test(jobId || "")) {
      port?.postMessage({ type: "cas:download-command-failed", error: "Invalid download ID." });
      return;
    }
    const command = type === "cas:pause-background-download"
      ? pauseBackgroundDownload
      : deleteBackgroundDownload;
    const task = command(jobId).then(
      () => port?.postMessage({ type: "cas:download-command-complete" }),
      (error) => port?.postMessage({
        type: "cas:download-command-failed",
        error: error.message || "CAS could not update this download.",
      })
    );
    event.waitUntil(task);
    return;
  }
  if (type !== "cas:start-background-download") return;
  const job = event.data.job;
  const port = event.ports[0];
  if (!isValidDownloadJob(job)) {
    port?.postMessage({ type: "cas:download-start-failed", error: "Invalid download request." });
    return;
  }
  if (backgroundDownloads.has(job.jobId)) {
    port?.postMessage({ type: "cas:download-started" });
    return;
  }

  const active = { controller: new AbortController(), task: null, userPauseRequested: false };
  active.task = downloadPackage(
    job,
    active.controller.signal,
    () => active.userPauseRequested
  ).finally(() => {
    if (backgroundDownloads.get(job.jobId) === active) backgroundDownloads.delete(job.jobId);
  });
  backgroundDownloads.set(job.jobId, active);
  const task = active.task;
  event.waitUntil(task);
  port?.postMessage({ type: "cas:download-started" });
});

async function routeRequest(request, clientId) {
  const appResponse = await maybeAppResponse(request, clientId);
  if (appResponse) return appResponse;

  const url = new URL(request.url);
  if (url.pathname.startsWith(`${APP_URL_PREFIX}/`)) return appFileNotFound();
  const isShellRequest = request.mode === "navigate" || url.pathname.endsWith("/index.html");
  if (isShellRequest) return shellResponse(request);

  return shellAssetResponse(request);
}

async function maybeAppResponse(request, clientId) {
  const resolved = await resolveAppRequest(request, clientId);
  if (!resolved) return null;

  try {
    let file = await readAppFileIfPresent(resolved.appId, resolved.relativePath);
    if (file) return appFileResponse(file, request);

    if (resolved.pageDirectory) {
      file = await readAppFileIfPresent(
        resolved.appId,
        `${resolved.pageDirectory}/${resolved.relativePath}`
      );
      if (file) return appFileResponse(file, request);
    }

    const directoryIndex = appDirectoryIndex(resolved.relativePath);
    if (directoryIndex !== resolved.relativePath) {
      const indexFile = await readAppFileIfPresent(resolved.appId, directoryIndex);
      if (indexFile) {
        const redirectUrl = `${APP_URL_PREFIX}/${resolved.appId}/${directoryIndex}${new URL(request.url).search}`;
        return Response.redirect(redirectUrl, 302);
      }
    }
    if (!/\.[^/]+$/.test(resolved.relativePath)) {
      file = await readAppFileIfPresent(resolved.appId, "index.html");
      if (file) return appFileResponse(file, request);
    }
    return appFileNotFound();
  } catch (error) {
    if (error?.name === "NotAllowedError") {
      return appErrorResponse("CAS storage access expired. Reconnect the CAS storage folder and try again.", 403);
    }
    if (error?.name === "NotFoundError") return appFileNotFound();
    console.error(`[CAS] could not read app "${resolved.appId}" from CAS storage:`, error);
    return appErrorResponse("CAS could not read this app from the selected storage folder.", 500);
  }
}

function appDirectoryIndex(relativePath) {
  const path = String(relativePath).replace(/^\/+/, "");
  if (path.endsWith("/")) return `${path}index.html`;
  if (!/\.[^/]+$/.test(path)) return `${path}/index.html`;
  return path;
}

async function readAppFileIfPresent(appId, relativePath) {
  try {
    return await readAppFile(appId, relativePath);
  } catch (error) {
    if (error?.name !== "NotFoundError" && error?.name !== "TypeMismatchError") throw error;
    if (relativePath.startsWith("assets/")) return null;
  }

  try {
    return await readAppFile(appId, `assets/${relativePath}`);
  } catch (error) {
    if (error?.name === "NotFoundError" || error?.name === "TypeMismatchError") return null;
    throw error;
  }
}

async function readAppFile(appId, relativePath) {
  const root = await getAppStorageRoot();
  let directory = await root.getDirectoryHandle("CAS");
  directory = await directory.getDirectoryHandle("apps");
  directory = await directory.getDirectoryHandle(appId);
  const segments = relativePath.split("/");
  for (const segment of segments.slice(0, -1)) {
    directory = await directory.getDirectoryHandle(segment);
  }
  const handle = await directory.getFileHandle(segments.at(-1));
  return handle.getFile();
}

async function getAppStorageRoot() {
  if (!appStorageRootPromise) {
    appStorageRootPromise = readStoredAppStorageRoot().catch((error) => {
      appStorageRootPromise = null;
      throw error;
    });
  }
  const root = await appStorageRootPromise;
  if (!root) {
    appStorageRootPromise = null;
    throw new Error("CAS storage folder is not connected.");
  }
  if (typeof root.queryPermission === "function" &&
      await root.queryPermission({ mode: "read" }) !== "granted") {
    appStorageRootPromise = null;
    const error = new Error("CAS storage read permission is unavailable.");
    error.name = "NotAllowedError";
    throw error;
  }
  return root;
}

function readStoredAppStorageRoot() {
  return new Promise((resolve, reject) => {
    const opening = indexedDB.open(FS_DB_NAME, 1);
    opening.onerror = () => reject(opening.error || new Error("Could not open CAS storage metadata."));
    opening.onsuccess = () => {
      const database = opening.result;
      if (!database.objectStoreNames.contains(FS_DB_STORE)) {
        database.close();
        resolve(null);
        return;
      }
      const transaction = database.transaction(FS_DB_STORE, "readonly");
      const request = transaction.objectStore(FS_DB_STORE).get(FS_DB_KEY);
      request.onsuccess = () => {
        database.close();
        resolve(request.result ?? null);
      };
      request.onerror = () => {
        database.close();
        reject(request.error || new Error("Could not read the CAS storage folder handle."));
      };
    };
  });
}

function appFileNotFound() {
  return appErrorResponse("App file not found in CAS storage.", 404);
}

function appErrorResponse(message, status) {
  return stampCoiHeaders(new Response(message, {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
  }));
}

function appFileResponse(file, request) {
  const headers = new Headers({
    "Content-Type": appMimeType(file.name),
    "Content-Length": String(file.size),
    "Cache-Control": "no-store",
    "Accept-Ranges": "bytes",
    "X-Content-Type-Options": "nosniff",
  });
  const range = request.headers.get("Range");
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!match || (!match[1] && !match[2])) {
      return stampCoiHeaders(new Response(null, {
        status: 416,
        headers: { "Content-Range": `bytes */${file.size}`, "Cache-Control": "no-store" },
      }));
    }
    const start = match[1] ? Number(match[1]) : Math.max(0, file.size - Number(match[2]));
    const end = match[2] && match[1] ? Math.min(file.size - 1, Number(match[2])) : file.size - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= file.size) {
      return stampCoiHeaders(new Response(null, {
        status: 416,
        headers: { "Content-Range": `bytes */${file.size}`, "Cache-Control": "no-store" },
      }));
    }
    const body = request.method === "HEAD" ? null : file.slice(start, end + 1);
    headers.set("Content-Length", String(end - start + 1));
    headers.set("Content-Range", `bytes ${start}-${end}/${file.size}`);
    return stampCoiHeaders(new Response(body, { status: 206, headers }));
  }
  return stampCoiHeaders(new Response(request.method === "HEAD" ? null : file, { headers }));
}

function appMimeType(filename) {
  const extension = filename.split(".").pop()?.toLowerCase();
  return ({
    html: "text/html; charset=utf-8",
    htm: "text/html; charset=utf-8",
    css: "text/css; charset=utf-8",
    js: "text/javascript; charset=utf-8",
    mjs: "text/javascript; charset=utf-8",
    json: "application/json; charset=utf-8",
    svg: "image/svg+xml",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    ico: "image/x-icon",
    txt: "text/plain; charset=utf-8",
    xml: "application/xml; charset=utf-8",
    wasm: "application/wasm",
    woff: "font/woff",
    woff2: "font/woff2",
    ttf: "font/ttf",
    otf: "font/otf",
    mp3: "audio/mpeg",
    mp4: "video/mp4",
    webm: "video/webm",
    pdf: "application/pdf",
  })[extension] || "application/octet-stream";
}

async function resolveAppRequest(request, clientId) {
  const url = new URL(request.url);
  const direct = parseAppPath(url.pathname);
  if (direct) {
    return {
      appId: direct.appId,
      relativePath: direct.relativePath,
    };
  }

  let clientApp = null;
  if (clientId) {
    const client = await self.clients.get(clientId);
    if (client) clientApp = parseAppPath(new URL(client.url).pathname);
  }
  if (!clientApp && request.referrer) {
    clientApp = parseAppPath(new URL(request.referrer).pathname);
  }
  if (!clientApp) return null;

  if (url.pathname.startsWith(`${BASE_PATH}/service-worker.js`)) return null;

  const relativePath = appRelativePath(url.pathname);
  if (!relativePath) return null;
  return {
    appId: clientApp.appId,
    relativePath,
    pageDirectory: clientApp.relativePath.split("/").slice(0, -1).join("/"),
  };
}

function parseAppPath(pathname) {
  const escapedPrefix = APP_URL_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = pathname.match(new RegExp(`^${escapedPrefix}/([^/]+)(/.*)?$`));
  if (!match) return null;
  let appId;
  try {
    appId = decodeURIComponent(match[1]);
  } catch {
    return null;
  }
  if (!/^[a-z0-9-]+$/.test(appId) || RESERVED_APP_IDS.has(appId)) return null;
  const relativePath = normalizeAppRelativePath(match[2] || "/index.html");
  if (!relativePath) return null;
  return { appId, relativePath };
}

function normalizeAppRelativePath(pathname) {
  if (!pathname || pathname === "/") return "index.html";
  const segments = pathname.split("/").filter(Boolean).map((segment) => {
    try {
      return decodeURIComponent(segment);
    } catch {
      return "";
    }
  });
  if (segments.some((segment) =>
    !segment || segment === "." || segment === ".." ||
    segment.includes("/") || segment.includes("\\") || segment.includes("\0")
  )) return null;
  return segments.join("/");
}

function appRelativePath(pathname) {
  const withoutBase = pathname.startsWith(BASE_PATH)
    ? pathname.slice(BASE_PATH.length)
    : pathname;
  return normalizeAppRelativePath(withoutBase);
}

function shouldKeepCache(name) {
  return name === SHELL_CACHE_NAME ||
    name === DOWNLOAD_CACHE_NAME ||
    name.startsWith("cas-store-");
}

function isValidDownloadJob(job) {
  if (!job || !/^[a-zA-Z0-9-]{1,80}$/.test(job.jobId)) return false;
  if (typeof job.name !== "string" || !job.name.trim()) return false;
  if (typeof job.filename !== "string" || !/^[a-zA-Z0-9._-]+\.hpk$/i.test(job.filename)) return false;
  try {
    return ["http:", "https:"].includes(new URL(job.url).protocol);
  } catch {
    return false;
  }
}

function downloadRequest(jobId, suffix) {
  return new Request(
    `${self.location.origin}${BASE_PATH}/__cas_downloads/${encodeURIComponent(jobId)}/${suffix}`
  );
}

function downloadManifestRequest(jobId) {
  return downloadRequest(jobId, "manifest");
}

function downloadChunkRequest(jobId, index) {
  return downloadRequest(jobId, `chunk/${index}`);
}

function downloadFullRequest(jobId) {
  return downloadRequest(jobId, "full");
}

async function readDownloadManifest(cache, jobId) {
  const response = await cache.match(downloadManifestRequest(jobId));
  return response ? response.json() : null;
}

async function saveDownloadManifest(cache, manifest) {
  manifest.updatedAt = Date.now();
  await cache.put(
    downloadManifestRequest(manifest.jobId),
    new Response(JSON.stringify(manifest), {
      headers: { "Content-Type": "application/json" },
    })
  );
}

async function clearDownloadChunks(cache, jobId) {
  const removals = [];
  for (const request of await cache.keys()) {
    const path = new URL(request.url).pathname;
    if (
      path.includes(`/__cas_downloads/${encodeURIComponent(jobId)}/chunk/`) ||
      path.endsWith(`/__cas_downloads/${encodeURIComponent(jobId)}/full`)
    ) {
      removals.push(cache.delete(request));
    }
  }
  await Promise.all(removals);
}

async function clearDownload(cache, jobId) {
  const prefix = `${BASE_PATH}/__cas_downloads/${encodeURIComponent(jobId)}/`;
  const removals = (await cache.keys())
    .filter((request) => new URL(request.url).pathname.startsWith(prefix))
    .map((request) => cache.delete(request));
  await Promise.all(removals);
}

async function pauseBackgroundDownload(jobId) {
  const active = backgroundDownloads.get(jobId);
  if (active) {
    active.userPauseRequested = true;
    active.controller.abort();
    await active.task;
  }

  const cache = await caches.open(DOWNLOAD_CACHE_NAME);
  const manifest = await readDownloadManifest(cache, jobId);
  if (!manifest || manifest.state === "complete") return;
  manifest.state = "paused";
  manifest.pauseReason = "user";
  manifest.error = "Paused by user.";
  await saveDownloadManifest(cache, manifest);
  await notifyDownloadClients({
    type: "cas:download-paused",
    jobId,
    error: manifest.error,
  });
}

async function deleteBackgroundDownload(jobId) {
  const active = backgroundDownloads.get(jobId);
  if (active) {
    active.userPauseRequested = true;
    active.controller.abort();
    await active.task;
  }

  const cache = await caches.open(DOWNLOAD_CACHE_NAME);
  await clearDownload(cache, jobId);
  await notifyDownloadClients({ type: "cas:download-deleted", jobId });
}

function downloadCredentials(url) {
  return url.origin === self.location.origin ? "same-origin" : "omit";
}

function downloadError(message, permanent = false) {
  const error = new Error(message);
  error.permanent = permanent;
  return error;
}

async function fetchWithRetry(job, url, options, phase, signal) {
  let lastError;
  for (let attempt = 0; attempt < DOWNLOAD_RETRIES; attempt += 1) {
    if (signal?.aborted) throw downloadError("Download paused by user.");
    try {
      const response = await fetch(url, { ...options, signal });
      if (response.status < 500 && response.status !== 408 && response.status !== 429) return response;
      lastError = new Error(`Download server responded with ${response.status}.`);
      await response.body?.cancel();
    } catch (error) {
      if (signal?.aborted) throw downloadError("Download paused by user.");
      lastError = error;
    }

    if (attempt + 1 < DOWNLOAD_RETRIES) {
      await notifyDownloadClients({
        type: "cas:download-progress",
        jobId: job.jobId,
        phase: `Retrying ${phase}`,
        progress: null,
        detail: `${lastError.message} Retry ${attempt + 2} of ${DOWNLOAD_RETRIES}.`,
      });
      await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
    }
  }
  throw downloadError(`Download paused after repeated connection errors: ${lastError.message}`);
}

async function inspectDownloadSource(job, signal) {
  const url = new URL(job.url);
  const options = {
    credentials: downloadCredentials(url),
    cache: "no-store",
  };
  const head = await fetchWithRetry(job, url.href, { ...options, method: "HEAD" }, "source check", signal);
  let totalBytes = head.ok ? Number(head.headers.get("content-length")) : null;
  let etag = head.ok ? head.headers.get("etag") || "" : "";
  if (!Number.isSafeInteger(totalBytes) || totalBytes <= 0) totalBytes = null;
  if (!head.ok && ![405, 501].includes(head.status) && head.status < 500) {
    throw downloadError(`HPK source check failed (${head.status}).`, true);
  }

  if (totalBytes === null) {
    const probe = await fetchWithRetry(job, url.href, {
      ...options,
      headers: { Range: "bytes=0-0" },
    }, "range check", signal);
    if (probe.status === 200) {
      const length = Number(probe.headers.get("content-length"));
      if (Number.isSafeInteger(length) && length > 0 && length <= MAX_NON_RESUMABLE_DOWNLOAD) {
        return { url, totalBytes: length, etag, fullResponse: probe };
      }
      await probe.body?.cancel();
      throw downloadError(
        "This server does not support resumable downloads, so CAS cannot safely download this large package.",
        true
      );
    }
    if (probe.status !== 206) {
      await probe.body?.cancel();
      throw downloadError(`The source does not support byte-range downloads (${probe.status}).`, true);
    }
    const contentRange = parseContentRange(probe.headers.get("content-range"));
    await probe.body?.cancel();
    if (!contentRange?.total) {
      throw downloadError("The server did not expose the package size required to resume this download.", true);
    }
    totalBytes = contentRange.total;
    etag = probe.headers.get("etag") || etag;
  }

  return { url, totalBytes, etag };
}

function parseContentRange(value) {
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(value || "");
  if (!match) return null;
  const [, startText, endText, totalText] = match;
  const start = Number(startText);
  const end = Number(endText);
  const total = Number(totalText);
  if (![start, end, total].every(Number.isSafeInteger) || start > end || end >= total) return null;
  return { start, end, total };
}

async function readCachedChunks(cache, manifest) {
  const count = Math.ceil(manifest.totalBytes / manifest.chunkSize);
  const chunks = new Set();
  let completedBytes = 0;
  for (let index = 0; index < count; index += 1) {
    const start = index * manifest.chunkSize;
    const end = Math.min(manifest.totalBytes, start + manifest.chunkSize) - 1;
    const response = await cache.match(downloadChunkRequest(manifest.jobId, index));
    if (
      response &&
      Number(response.headers.get("X-CAS-Range-Start")) === start &&
      Number(response.headers.get("X-CAS-Range-End")) === end &&
      Number(response.headers.get("X-CAS-Chunk-Length")) === end - start + 1
    ) {
      chunks.add(index);
      completedBytes += end - start + 1;
    } else if (response) {
      await cache.delete(downloadChunkRequest(manifest.jobId, index));
    }
  }
  manifest.completedChunks = [...chunks];
  manifest.completedBytes = completedBytes;
  return chunks;
}

function notifyDownloadProgress(manifest, phase = "Downloading package") {
  const progress = manifest.totalBytes
    ? Math.min(99, Math.floor(manifest.completedBytes / manifest.totalBytes * 100))
    : null;
  return notifyDownloadClients({
    type: "cas:download-progress",
    jobId: manifest.jobId,
    phase,
    progress,
    detail: manifest.totalBytes
      ? `${manifest.completedBytes} of ${manifest.totalBytes} bytes downloaded`
      : "Preparing resumable download",
  });
}

async function downloadFullResponse(cache, manifest, response) {
  const totalBytes = Number(response.headers.get("content-length"));
  if (!Number.isSafeInteger(totalBytes) || totalBytes <= 0 || totalBytes > MAX_NON_RESUMABLE_DOWNLOAD) {
    await response.body?.cancel();
    throw downloadError("The package source cannot safely provide this non-resumable download.", true);
  }
  const headers = new Headers(response.headers);
  let received = 0;
  if (response.body) {
    const [cacheStream, progressStream] = response.body.tee();
    const readProgress = async () => {
      const reader = progressStream.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        received += value.byteLength;
        manifest.completedBytes = received;
        await notifyDownloadProgress(manifest);
      }
    };
    await Promise.all([
      cache.put(downloadFullRequest(manifest.jobId), new Response(cacheStream, {
        status: response.status,
        statusText: response.statusText,
        headers,
      })),
      readProgress(),
    ]);
  } else {
    const blob = await response.blob();
    received = blob.size;
    await cache.put(downloadFullRequest(manifest.jobId), new Response(blob, {
      status: response.status,
      statusText: response.statusText,
      headers,
    }));
  }
  if (received !== totalBytes) {
    throw downloadError(`Download size mismatch: expected ${totalBytes} bytes, received ${received}.`);
  }
  manifest.mode = "full";
  manifest.totalBytes = totalBytes;
  manifest.state = "complete";
  await saveDownloadManifest(cache, manifest);
}

async function downloadRangeChunk(cache, manifest, index, info, signal) {
  const start = index * manifest.chunkSize;
  const end = Math.min(manifest.totalBytes, start + manifest.chunkSize) - 1;
  const response = await fetchWithRetry(manifest, info.url.href, {
    credentials: downloadCredentials(info.url),
    cache: "no-store",
    headers: { Range: `bytes=${start}-${end}` },
  }, `chunk ${index + 1}`, signal);
  if (
    response.status === 200 &&
    manifest.completedBytes === 0 &&
    manifest.totalBytes <= MAX_NON_RESUMABLE_DOWNLOAD &&
    Number(response.headers.get("content-length")) === manifest.totalBytes
  ) {
    await downloadFullResponse(cache, manifest, response);
    await notifyDownloadClients({
      type: "cas:download-complete",
      jobId: manifest.jobId,
      detail: `${manifest.totalBytes} bytes downloaded`,
    });
    return false;
  }
  if (response.status !== 206) {
    await response.body?.cancel();
    throw downloadError(
      response.status === 200
        ? "The package source stopped honoring byte ranges; resume is unsafe."
        : `Package range request failed (${response.status}).`,
      true
    );
  }

  const contentRange = parseContentRange(response.headers.get("content-range"));
  if (contentRange && (
    contentRange.start !== start ||
    contentRange.end !== end ||
    contentRange.total !== manifest.totalBytes
  )) {
    await response.body?.cancel();
    throw downloadError("Package range metadata changed during download.", true);
  }
  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > 0 && contentLength !== end - start + 1) {
    await response.body?.cancel();
    throw downloadError("The server returned an incomplete package range.", true);
  }
  const responseEtag = response.headers.get("etag") || "";
  if (manifest.etag && responseEtag && manifest.etag !== responseEtag) {
    await response.body?.cancel();
    throw downloadError("The package changed while it was being downloaded.", true);
  }
  if (!response.body) throw downloadError("The package range response had no body.", true);

  const reader = response.body.getReader();
  const parts = [];
  const expectedLength = end - start + 1;
  let received = 0;
  let lastProgress = -1;
  let lastSentAt = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > expectedLength) {
        throw downloadError("The server returned more data than requested for a package range.", true);
      }
      parts.push(value);
      const progress = Math.min(99, Math.floor(
        (manifest.completedBytes + received) / manifest.totalBytes * 100
      ));
      const now = Date.now();
      if (progress !== lastProgress || now - lastSentAt >= 500) {
        lastProgress = progress;
        lastSentAt = now;
        await notifyDownloadClients({
          type: "cas:download-progress",
          jobId: manifest.jobId,
          phase: "Downloading package",
          progress,
          detail: `${manifest.completedBytes + received} of ${manifest.totalBytes} bytes downloaded`,
        });
      }
    }
  } catch (error) {
    await reader.cancel(error).catch(() => {});
    throw error;
  }
  if (received !== expectedLength) {
    throw downloadError(`Download paused during chunk ${index + 1}; the partial chunk will be retried.`);
  }

  const headers = new Headers(response.headers);
  headers.delete("Content-Range");
  headers.delete("Content-Length");
  headers.delete("Content-Encoding");
  headers.delete("Content-MD5");
  headers.set("X-CAS-Range-Start", String(start));
  headers.set("X-CAS-Range-End", String(end));
  headers.set("X-CAS-Chunk-Length", String(expectedLength));
  await cache.put(downloadChunkRequest(manifest.jobId, index), new Response(new Blob(parts), {
    status: 200,
    statusText: "OK",
    headers,
  }));
  if (!manifest.etag && responseEtag) manifest.etag = responseEtag;
  manifest.completedChunks.push(index);
  manifest.completedBytes += end - start + 1;
  await saveDownloadManifest(cache, manifest);
  await notifyDownloadProgress(manifest);
  return true;
}

async function downloadPackage(job, signal, isUserPauseRequested = () => false) {
  let cache;
  let manifest;
  try {
    cache = await caches.open(DOWNLOAD_CACHE_NAME);
    manifest = await readDownloadManifest(cache, job.jobId);
    if (manifest?.state === "complete") {
      await notifyDownloadClients({
        type: "cas:download-complete",
        jobId: job.jobId,
        detail: `${manifest.totalBytes} bytes downloaded`,
      });
      return;
    }
    if (manifest && manifest.url !== job.url) {
      await clearDownload(cache, job.jobId);
      manifest = null;
    }
    manifest ??= {
      ...job,
      state: "downloading",
      mode: "ranges",
      chunkSize: DOWNLOAD_CHUNK_SIZE,
      totalBytes: null,
      completedBytes: 0,
      completedChunks: [],
    };
    manifest.state = "downloading";
    delete manifest.pauseReason;
    delete manifest.error;
    await saveDownloadManifest(cache, manifest);
    await notifyDownloadClients({
      type: "cas:download-progress",
      jobId: job.jobId,
      phase: "Checking resumable download",
      progress: null,
      detail: "Checking package source and saved chunks",
    });

    const info = await inspectDownloadSource(job, signal);
    if (manifest.totalBytes && (
      manifest.totalBytes !== info.totalBytes ||
      (manifest.etag && info.etag && manifest.etag !== info.etag)
    )) {
      await clearDownloadChunks(cache, job.jobId);
      manifest.completedBytes = 0;
      manifest.completedChunks = [];
    }
    manifest.totalBytes = info.totalBytes;
    manifest.etag = info.etag || manifest.etag || "";
    const chunks = await readCachedChunks(cache, manifest);
    if (info.fullResponse) {
      if (manifest.completedBytes > 0) {
        await info.fullResponse.body?.cancel();
        throw downloadError("This package source no longer supports resuming its saved chunks.", true);
      }
      await downloadFullResponse(cache, manifest, info.fullResponse);
    } else {
      manifest.mode = "ranges";
      await saveDownloadManifest(cache, manifest);
      await notifyDownloadProgress(manifest);
      const count = Math.ceil(manifest.totalBytes / manifest.chunkSize);
      for (let index = 0; index < count; index += 1) {
        if (signal?.aborted) throw downloadError("Download paused by user.");
        if (chunks.has(index)) continue;
        const stored = await downloadRangeChunk(cache, manifest, index, info, signal);
        if (!stored) return;
      }
      manifest.completedBytes = manifest.totalBytes;
      manifest.state = "complete";
      await saveDownloadManifest(cache, manifest);
    }
    await notifyDownloadClients({
      type: "cas:download-complete",
      jobId: job.jobId,
      detail: `${manifest.totalBytes} bytes downloaded`,
    });
  } catch (error) {
    if (cache && manifest) {
      if (error.permanent) {
        try {
          await clearDownload(cache, job.jobId);
        } catch (cleanupError) {
          console.error(`[CAS] could not clear invalid download for "${job.name}":`, cleanupError);
        }
      } else {
        manifest.state = "paused";
        if (isUserPauseRequested()) manifest.pauseReason = "user";
        manifest.error = isUserPauseRequested() ? "Paused by user." : error.message;
        try {
          await saveDownloadManifest(cache, manifest);
        } catch (saveError) {
          console.error(`[CAS] could not save paused download status for "${job.name}":`, saveError);
        }
      }
    }
    await notifyDownloadClients({
      type: error.permanent ? "cas:download-failed" : "cas:download-paused",
      jobId: job.jobId,
      error: isUserPauseRequested() ? "Paused by user." : error.message,
    });
    if (isUserPauseRequested()) {
      console.info(`[CAS] background download paused by user for "${job.name}".`);
    } else {
      console.error(`[CAS] background download ${error.permanent ? "failed" : "paused"} for "${job.name}":`, error);
    }
  }
}

async function notifyDownloadClients(message) {
  try {
    const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of clients) client.postMessage(message);
  } catch (error) {
    console.error("[CAS] could not notify open windows about a background download:", error);
  }
}

async function shellResponse(request) {
  const cache = await caches.open(SHELL_CACHE_NAME);
  const cached = await cache.match(request, { ignoreSearch: true });
  if (cached) {
    refreshShellCache(request, cache);
    return stampCoiHeaders(cached);
  }

  try {
    const network = await fetch(request);
    if (network.ok) {
      await cache.put(SHELL_URL, network.clone());
    }
    return stampCoiHeaders(network);
  } catch (err) {
    const cached = await cache.match(SHELL_URL);
    if (cached) return stampCoiHeaders(cached);
    throw err;
  }
}

async function shellAssetResponse(request) {
  const cache = await caches.open(SHELL_CACHE_NAME);
  const cached = await cache.match(request, { ignoreSearch: true });
  if (cached) return stampCoiHeaders(cached);

  try {
    const network = await fetch(request);
    if (network.ok) await cache.put(request, network.clone());
    return stampCoiHeaders(network);
  } catch (err) {
    throw err;
  }
}

function refreshShellCache(request, cache) {
  fetch(request)
    .then((response) => {
      if (response.ok) return cache.put(request, response);
      return undefined;
    })
    .catch(() => undefined);
}

async function withCoiHeaders(request) {
  return stampCoiHeaders(await fetch(request));
}

function stampCoiHeaders(response) {
  if (response.type === "opaque" || response.status === 0) return response;

  const headers = new Headers(response.headers);
  headers.set("Cross-Origin-Embedder-Policy", "require-corp");
  headers.set("Cross-Origin-Opener-Policy", "same-origin");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
