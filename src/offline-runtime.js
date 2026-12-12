/**
 * offline-runtime.js
 * -----------------------------------------------------------------------
 * Browser-native offline app runtime. Serves installed files from CAS's
 * filesystem storage and opens a preview shell that hosts the app in an
 * iframe at /apps/[appId]/index.html.
 * -----------------------------------------------------------------------
 */

import { fs } from "./fs-manager.js";
import { loadPersistedStorage, buildStorageSyncScript } from "./storage-sync.js";
import { CAS_PERMS_CLIENT_SRC } from "./cas-perms-client.js";
import { attachBridge } from "./cas-perms-bridge.js";
import { openZip } from "./zip-reader.js";
import {
  completeInstallJob,
  createInstallJob,
  failInstallJob,
  updateInstallJob,
} from "./install-jobs.js";

const APP_INDEX_PATH = "index.html";
const APP_SOURCE_INDEX_PATH = ["CAS", "apps", "runtime"];
const RESERVED_APP_IDS = new Set(["assets", "localstorage", "runtime", "storage"]);

function appUrlPrefix() {
  const base = new URL("../", import.meta.url).pathname.replace(/\/$/, "");
  return `${base}/apps`;
}

function formatDuration(seconds) {
  if (seconds < 60) return `${Math.ceil(seconds)}s`;
  return `${Math.floor(seconds / 60)}m ${Math.ceil(seconds % 60)}s`;
}

/**
 * Launches an installed app after preparing only its small HTML shell.
 * The service worker streams all app files directly from CAS storage.
 */
export async function launchOfflineApp(app) {
  const started = performance.now();
  const jobId = createInstallJob(app.name, "Opening app", {
    category: "launch",
    appId: app.appId,
    progress: 0,
  });
  console.info(`[CAS] launching "${app.name}": opening app window`);
  let appWindow;
  try {
    appWindow = window.open("", `cas-app-${app.appId}`, "popup,width=1024,height=768");
  } catch (error) {
    failInstallJob(jobId, error);
    throw error;
  }
  if (!appWindow) {
    failInstallJob(jobId, new Error("The browser blocked the app window."));
    throw new Error("The browser blocked the app window. Allow pop-ups for this site and try again.");
  }
  let launchCompleted = false;
  appWindow.addEventListener("pagehide", () => {
    if (!launchCompleted) failInstallJob(jobId, new Error("The app window closed before its launch completed."));
  }, { once: true });

  appWindow.document.open();
  appWindow.document.write(buildShellDocument(app.name));
  appWindow.document.close();
  appWindow.document.title = app.name;

  try {
    await ensureAppFileServingWorker();
    await clearLegacyAppCaches();
    updateInstallJob(jobId, "Preparing app", 25, "Loading the app shell from CAS storage");
    await prepareOfflineApp(app, (completed, total) => {
      updateInstallJob(
        jobId,
        "Unpacking legacy app assets",
        25 + Math.floor(completed / total * 55),
        `${completed} of ${total} files`
      );
    });
    console.info(`[CAS] launching "${app.name}": ready after ${formatDuration((performance.now() - started) / 1000)}`);
    updateInstallJob(jobId, "Opening app window", 90, "App files are streamed from CAS storage");
    mountPreview(appWindow, app, () => {
      launchCompleted = true;
      completeInstallJob(jobId, "App launched");
    });
    return appWindow;
  } catch (err) {
    failInstallJob(jobId, err);
    appWindow.document.body.textContent = `Could not launch ${app.name}: ${err.message}`;
    throw err;
  }
}

async function clearLegacyAppCaches() {
  const legacyCaches = (await caches.keys()).filter((name) => name.startsWith("cas-app-"));
  if (!legacyCaches.length) return;

  await Promise.all(legacyCaches.map((name) => caches.delete(name)));
  const remaining = (await caches.keys()).filter((name) => name.startsWith("cas-app-"));
  if (remaining.length) {
    throw new Error(`Could not remove legacy app caches: ${remaining.join(", ")}.`);
  }
  console.info(`[CAS] removed ${legacyCaches.length} legacy app cache${legacyCaches.length === 1 ? "" : "s"}.`);
}

async function ensureAppFileServingWorker() {
  if (!("serviceWorker" in navigator)) {
    throw new Error("Offline apps need the CAS service worker to stream files from CAS storage.");
  }
  const scriptUrl = new URL("../service-worker.js?v=26", import.meta.url).href;
  const scope = new URL("../", import.meta.url).pathname;
  const registration = await navigator.serviceWorker.register(scriptUrl, {
    scope,
    updateViaCache: "none",
  });
  const isExpectedWorker = (worker) => {
    if (!worker) return false;
    const actualUrl = new URL(worker.scriptURL);
    const expectedUrl = new URL(scriptUrl);
    return actualUrl.origin === expectedUrl.origin &&
      actualUrl.pathname === expectedUrl.pathname &&
      actualUrl.searchParams.get("v") === expectedUrl.searchParams.get("v");
  };
  if (isExpectedWorker(registration.active)) return;

  await registration.update();
  await new Promise((resolve, reject) => {
    const timeout = window.setTimeout(() => {
      cleanup();
      reject(new Error("CAS's filesystem app service worker did not become active. Reload CAS and try again."));
    }, 60000);
    let installingWorker = registration.installing;
    const check = () => {
      if (isExpectedWorker(registration.active)) {
        cleanup();
        resolve();
        return;
      }
      if (installingWorker?.state === "redundant") {
        cleanup();
        reject(new Error("CAS's filesystem app service worker failed to install."));
      }
    };
    const watchInstalling = () => {
      installingWorker = registration.installing || installingWorker;
      installingWorker?.addEventListener("statechange", check);
      check();
    };
    const cleanup = () => {
      window.clearTimeout(timeout);
      registration.removeEventListener("updatefound", watchInstalling);
    };
    registration.addEventListener("updatefound", watchInstalling);
    watchInstalling();
  });
}

/**
 * Refreshes the shell with this app's current filesystem-backed localStorage.
 */
export async function prepareOfflineApp(app, onProgress = () => {}) {
  if (RESERVED_APP_IDS.has(app.appId)) {
    throw new Error(`App ID "${app.appId}" conflicts with a CAS storage directory.`);
  }
  await unpackLegacyAssets(app.appId, onProgress);
  const sourceIndex = await readSourceIndex(app.appId);
  const storageSnapshot = await loadPersistedStorage(app.appId);
  const preparedIndex = injectAppShell(sourceIndex, app.appId, storageSnapshot);
  await fs.writeFile(["CAS", "apps", app.appId, APP_INDEX_PATH], preparedIndex);
}

/**
 * Extracts an app archive directly into the selected CAS folder.
 */
export async function stageOfflineAppFromArchive(app, zip, iconBlob, onProgress = () => {}) {
  const manifestIndex = zip.file(APP_INDEX_PATH);
  if (!manifestIndex) {
    throw new Error(`Invalid .hpk: offline app "${app.appId}" is missing index.html.`);
  }

  const indexHtml = await manifestIndex.async("string");
  const assetEntries = collectAssetEntriesFromZip(zip, app.appId);
  onProgress(0, assetEntries.length || 1);
  await persistAppFilesToDisk({
    appId: app.appId,
    indexHtml,
    iconBlob,
    assetEntries,
    onProgress,
  });
  console.info(`[CAS] installed "${app.appId}" directly into the CAS storage folder.`);
}

async function persistAppFilesToDisk({ appId, indexHtml, iconBlob, assetEntries, onProgress }) {
  await fs.writeFile([...APP_SOURCE_INDEX_PATH, appId, "index.html"], indexHtml);
  await fs.writeFile(["CAS", "apps", appId, "index.html"], injectAppShell(indexHtml, appId, {}));
  if (iconBlob) {
    await fs.writeFile(["CAS", "apps", appId, "icon.png"], iconBlob);
  }
  console.info(`[CAS] writing ${assetEntries.length} app files directly to CAS storage for "${appId}"`);
  for (const [index, entry] of assetEntries.entries()) {
    if (shouldSkipDirectAsset(entry.path)) {
      console.info(`[CAS] skipping metadata asset "${entry.path}" in direct-storage mode`);
      onProgress(index + 1, assetEntries.length || 1);
      continue;
    }
    const pathSegments = safeStorageSegments(entry.path);
    if (!pathSegments) {
      console.warn(`[CAS] skipped asset that cannot be represented in CAS storage: ${entry.path}`);
      onProgress(index + 1, assetEntries.length || 1);
      continue;
    }
    try {
      if (entry.zipEntry?.stream) {
        await fs.writeFileStream(["CAS", "apps", appId, ...pathSegments], entry.zipEntry.stream());
      } else {
        const bytes = await readAssetBytes(entry);
        await fs.writeFile(
          ["CAS", "apps", appId, ...pathSegments],
          new Blob([bytes], { type: guessMimeType(entry.path) })
        );
      }
    } catch (err) {
      console.error(`[CAS] could not write asset "${entry.path}" directly to CAS storage; continuing:`, err);
      throw err;
    }
    onProgress(index + 1, assetEntries.length || 1);
  }
}

async function readAssetBytes(entry) {
  if (entry.zipEntry) return new Uint8Array(await entry.zipEntry.async("uint8array"));
  if (entry.fileHandle) return new Uint8Array(await (await entry.fileHandle.getFile()).arrayBuffer());
  return entry.bytes;
}

async function readSourceIndex(appId) {
  const sourcePath = [...APP_SOURCE_INDEX_PATH, appId, APP_INDEX_PATH];
  const savedSource = await fs.readText(sourcePath);
  if (savedSource !== null) return savedSource;

  const installedIndex = await fs.readText(["CAS", "apps", appId, APP_INDEX_PATH]);
  if (installedIndex === null) throw new Error(`Installed app "${appId}" is missing index.html.`);
  const source = stripAppShell(installedIndex, appId);
  await fs.writeFile(sourcePath, source);
  return source;
}

async function unpackLegacyAssets(appId, onProgress) {
  const archivePath = ["CAS", "apps", "assets", appId, "assets.zip"];
  const archive = await fs.readFile(archivePath);
  if (!archive) return;

  const zip = await openZip(archive);
  const entries = collectAssetEntriesFromZip(zip, appId);
  for (const [index, entry] of entries.entries()) {
    const segments = safeStorageSegments(entry.path);
    if (!segments) {
      throw new Error(`Legacy app asset path cannot be stored safely: ${entry.path}`);
    }
    const target = ["CAS", "apps", appId, ...segments];
    let existing;
    try {
      existing = await fs.readFile(target);
    } catch (error) {
      if (error?.name !== "TypeMismatchError") throw error;
    }
    if (!existing) {
      if (entry.zipEntry?.stream) {
        await fs.writeFileStream(target, entry.zipEntry.stream());
      } else {
        const bytes = await readAssetBytes(entry);
        await fs.writeFile(target, new Blob([bytes], { type: guessMimeType(entry.path) }));
      }
    }
    onProgress(index + 1, entries.length || 1);
  }
  await fs.removeEntry(archivePath);
  console.info(`[CAS] unpacked legacy app assets into CAS storage for "${appId}" and removed assets.zip`);
}

function stripAppShell(html, appId) {
  const appBase = `${appUrlPrefix()}/${appId}/`;
  const injectedMarkers = [
    "data-cas-shell=",
    "Offline apps cannot register service workers managed by CAS.",
    "cas:localstorage-sync",
    "var isWorkerContext = typeof window === \"undefined\";",
    "function normalizeAppRoute",
  ];
  return String(html)
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, (script) =>
      injectedMarkers.some((marker) => script.includes(marker)) ? "" : script
    )
    .replace(new RegExp(`<base\\b[^>]*href=["']${escapeRegExp(appBase)}["'][^>]*>`, "gi"), "")
    .replace(
      new RegExp(`<link\\b[^>]*href=["']${escapeRegExp(`${appBase}icon.png`)}["'][^>]*>`, "gi"),
      ""
    );
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function shouldSkipDirectAsset(path) {
  const segments = String(path).split("/");
  return segments.some((segment) =>
    segment === ".git" ||
    segment === ".svn" ||
    segment === ".hg" ||
    segment.toLowerCase() === "thumbs.db" ||
    segment.toLowerCase() === ".ds_store"
  );
}

function safeStorageSegments(path) {
  const segments = String(path).split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) return null;
  return segments.map((segment) => {
    let safe = segment.replace(/[\u0000-\u001f<>:"/\\|?*]/g, "_").trim();
    if (!safe || safe === "." || safe === "..") safe = "_";
    if (/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(safe)) safe = `_${safe}`;
    return safe.replace(/[. ]+$/, "_");
  });
}

function injectAppShell(indexHtml, appId, storageSnapshot) {
  const baseTag = `<base href="${appUrlPrefix()}/${appId}/">`;
  const faviconTag = `<link rel="icon" type="image/png" href="${appUrlPrefix()}/${appId}/icon.png">`;
  const storageScript = buildStorageSyncScript(storageSnapshot)
    .replace("<script>", '<script data-cas-shell="storage">');
  const casScript = `<script data-cas-shell="api">${CAS_PERMS_CLIENT_SRC}</script>`;
  const appNavigationScript = buildAppNavigationScript(appId);

  const serviceWorkerGuard = buildServiceWorkerGuardScript();
  const headSnippets = `${baseTag}\n${faviconTag}\n${storageScript}\n${casScript}\n${appNavigationScript}`;
  let html = rewriteAssetUrls(indexHtml, appId);
  if (/<!doctype[^>]*>/i.test(html)) {
    html = html.replace(/<!doctype[^>]*>/i, (doctype) => `${doctype}\n${serviceWorkerGuard}`);
  } else {
    html = `${serviceWorkerGuard}\n${html}`;
  }
  if (/<head(?:\s[^>]*)?>/i.test(html)) {
    html = html.replace(/<head(?:\s[^>]*)?>/i, (head) => `${head}\n${headSnippets}`);
  } else {
    html = `${headSnippets}\n${html}`;
  }

  return html;
}

function buildServiceWorkerGuardScript() {
  return `<script data-cas-shell="guard">
(function () {
  if (!("serviceWorker" in navigator)) return;
  var deny = function () {
    return Promise.reject(new DOMException("Offline apps cannot register service workers managed by CAS.", "SecurityError"));
  };
  try {
    var prototype = Object.getPrototypeOf(navigator.serviceWorker);
    Object.defineProperty(prototype, "register", { configurable: false, writable: false, value: deny });
  } catch (error) {
    console.error("[CAS] could not lock app service-worker registration:", error);
    try { navigator.serviceWorker.register = deny; } catch (_) {}
  }
}());
</script>`;
}

function buildAppNavigationScript(appId) {
  const appBase = `${appUrlPrefix()}/${appId}/`;
  const baseJson = JSON.stringify(appBase);
  return `<script data-cas-shell="navigation">
(function () {
  var appBase = new URL(${baseJson}, location.href).href;
  var appPath = new URL(appBase).pathname;
  var casPath = appPath.slice(0, appPath.indexOf("/apps/"));
  function openAppRoute(url, target, features) {
    var destination = normalizeAppRoute(url);
    var child = originalOpen.call(window, "", target || "_blank", features || "popup");
    if (!child) return child;
    child.document.open();
    child.document.write("<!doctype html><title>Loading app…</title><p>Loading…</p>");
    child.document.close();
    fetch(destination).then(function (response) {
      if (!response.ok) throw new Error("HTTP " + response.status);
      return response.text();
    }).then(function (markup) {
      var base = '<base href="' + appBase.replace(/"/g, "&quot;") + '">';
      child.document.open();
      child.document.write(markup.replace(/<head(\\s[^>]*)?>/i, function (head) {
        return head + base;
      }));
      child.document.close();
      child.focus();
    }).catch(function (error) {
      console.error("[CAS] could not open app route", destination.href, error);
      child.document.body.textContent = "Could not load app page.";
    });
    return child;
  }
  var originalOpen = window.open;
  function normalizeAppRoute(href) {
    var destination = new URL(href, appBase);
    var before = destination.href;
    if (destination.origin === location.origin &&
        destination.pathname.indexOf(appPath) !== 0) {
      if (casPath && (destination.pathname === casPath ||
          destination.pathname.indexOf(casPath + "/") === 0)) {
        destination.pathname = appPath + destination.pathname.slice(casPath.length).replace(/^\\/+/, "");
      } else {
        destination.pathname = appPath + destination.pathname.replace(/^\\/+/, "");
      }
    }
    if (destination.href !== before) {
      console.info("[CAS] app route normalized:", before, "->", destination.href);
    }
    return destination.href;
  }
  function normalizeTargetLinks() {
    document.querySelectorAll("a[target='_blank'],a[target='_new']").forEach(function (link) {
      var href = link.getAttribute("href");
      if (!href || /^(?:[a-z][a-z0-9+.-]*:|\\/\\/|#|javascript:)/i.test(href)) return;
      try {
        var target = new URL(href, appBase);
        if (target.origin === location.origin && target.pathname.indexOf(appPath) === 0) {
          link.setAttribute("href", normalizeAppRoute(href));
        }
      } catch (_) {}
    });
  }
  new MutationObserver(normalizeTargetLinks).observe(document.documentElement, { childList: true, subtree: true });
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", normalizeTargetLinks, { once: true });
  } else {
    normalizeTargetLinks();
  }
  window.open = function (url, target, features) {
    if (typeof url === "string" && !/^(?:[a-z][a-z0-9+.-]*:|\\/\\/|#|javascript:)/i.test(url)) {
      try { return openAppRoute(normalizeAppRoute(url), target, features); } catch (_) {}
    }
    return originalOpen.call(window, url, target, features);
  };
  document.addEventListener("click", function (event) {
    var link = event.target && event.target.closest ? event.target.closest("a[href]") : null;
    if (!link) return;
    var href = link.getAttribute("href");
    var target = (link.getAttribute("target") || "").toLowerCase();
    if (!href || /^(?:[a-z][a-z0-9+.-]*:|\\/\\/|#|javascript:)/i.test(href)) return;
    if (target === "_blank" || target === "_new") {
      event.preventDefault();
      event.stopImmediatePropagation();
      var destination = normalizeAppRoute(href);
      link.setAttribute("href", destination);
      openAppRoute(destination, "_blank", "popup");
    } else if (target === "_top" || target === "_parent") {
      event.preventDefault();
      event.stopImmediatePropagation();
      window.location.assign(normalizeAppRoute(href));
    } else if (href.charAt(0) === "/") {
      link.setAttribute("href", normalizeAppRoute(href));
    }
  }, true);
}());
</script>`;
}

function rewriteAssetUrls(html, appId) {
  const appBase = `${appUrlPrefix()}/${appId}/`;
  const rootPrefix = appBase.slice(0, appBase.indexOf("/apps/"));
  return String(html)
    .replace(/(["'(])\/(?!\/)/g, (match, prefix, offset, source) => {
      const rest = source.slice(offset + match.length);
      if (rest.startsWith(appBase.slice(1)) || rest.startsWith(rootPrefix.slice(1))) return match;
      return `${prefix}${appBase}`;
    })
    .replace(/url\(\s*\/(?!\/)/g, (match, offset, source) => {
      const rest = source.slice(offset + match.length);
      if (rest.startsWith(appBase.slice(1)) || rest.startsWith(rootPrefix.slice(1))) return match;
      return `url(${appBase}`;
    });
}

function mountPreview(appWindow, app, onReady = () => {}) {
  const frame = appWindow.document.getElementById("cas-offline-frame");
  const status = appWindow.document.getElementById("cas-offline-status");
  const appUrl = `${appUrlPrefix()}/${app.appId}/${APP_INDEX_PATH}`;

  frame.addEventListener(
    "load",
    () => {
      if (status) status.textContent = "";
      onReady();
      if (frame.contentWindow) {
        attachBridge(frame.contentWindow, {
          appId: app.appId,
          appName: app.name,
          kind: "window",
          origin: window.location.origin,
        });
      }
    },
    { once: true }
  );

  appWindow.addEventListener("message", (event) => {
    if (event.source !== frame.contentWindow) return;
    if (event.data?.type !== "cas:localstorage-sync") return;
    if (!appWindow.opener || appWindow.opener.closed) return;
    appWindow.opener.postMessage(event.data, window.location.origin);
  });

  frame.src = appUrl;
}

function collectAssetEntriesFromZip(zip, appId) {
  const entries = [];
  const looksLikeHpk = Object.values(zip.files).some(
    (entry) => !entry.dir && (entry.name === "manifest.json" || entry.name === "index.html" || entry.name === "icon.png")
  );
  const hasAssetsPrefix = Object.values(zip.files).some((entry) => !entry.dir && entry.name.startsWith("assets/"));
  for (const entry of Object.values(zip.files)) {
    if (entry.dir) continue;
    let rawPath = null;
    if (hasAssetsPrefix) {
      if (entry.name.startsWith("assets/")) {
        rawPath = entry.name;
      } else if (!looksLikeHpk) {
        rawPath = entry.name;
      }
    } else if (!looksLikeHpk) {
      rawPath = entry.name;
    }
    if (!rawPath) continue;
    const relativePath = sanitizeRelativePath(rawPath);
    if (!relativePath) {
      console.warn(`[CAS] skipped unsafe asset path in "${appId}": ${entry.name}`);
      continue;
    }
    if (shouldSkipDirectAsset(relativePath)) {
      console.info(`[CAS] skipped archive metadata asset "${relativePath}"`);
      continue;
    }
    entries.push({ path: relativePath, zipEntry: entry });
  }
  return entries;
}

function guessMimeType(path) {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  switch (ext) {
    case "html":
    case "htm":
      return "text/html; charset=utf-8";
    case "css":
      return "text/css; charset=utf-8";
    case "js":
    case "mjs":
      return "text/javascript; charset=utf-8";
    case "json":
      return "application/json; charset=utf-8";
    case "svg":
      return "image/svg+xml";
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "gif":
      return "image/gif";
    case "webp":
      return "image/webp";
    case "ico":
      return "image/x-icon";
    case "txt":
      return "text/plain; charset=utf-8";
    case "xml":
      return "application/xml; charset=utf-8";
    case "woff":
      return "font/woff";
    case "woff2":
      return "font/woff2";
    case "mp3":
      return "audio/mpeg";
    case "mp4":
      return "video/mp4";
    case "webm":
      return "video/webm";
    case "pdf":
      return "application/pdf";
    case "wasm":
      return "application/wasm";
    default:
      return "application/octet-stream";
  }
}

function sanitizeRelativePath(name) {
  const out = [];
  for (const raw of String(name).replace(/\\/g, "/").split("/")) {
    const segment = raw.trim();
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (out.length === 0) return null;
      out.pop();
      continue;
    }
    out.push(segment);
  }
  return out.length ? out.join("/") : null;
}

function buildShellDocument(appName) {
  const safeName = escapeHtml(appName);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${safeName}</title>
  <style>
    html, body { margin: 0; width: 100%; height: 100%; background: #141218; color: #e9e1ff; }
    body { display: grid; grid-template-rows: auto 1fr; font: 14px/1.4 system-ui, sans-serif; }
    #cas-offline-status { padding: 12px 16px; color: #cbb7ff; }
    #cas-offline-frame { border: 0; width: 100%; height: 100%; background: #fff; }
  </style>
</head>
<body>
  <div id="cas-offline-status">Loading ${safeName}…</div>
  <iframe id="cas-offline-frame" title="${safeName}"></iframe>
  <script>
    (function () {
      var frame = document.getElementById("cas-offline-frame");
      window.addEventListener("message", function (event) {
        if (!event.data || event.data.type !== "cas:localstorage-sync") return;
        if (event.source !== frame.contentWindow) return;
        if (!window.opener || window.opener.closed) return;
        window.opener.postMessage(event.data, window.location.origin);
      });
    })();
  </script>
</body>
</html>`;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
