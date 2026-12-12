/**
 * cas-perms-bridge.js
 * -----------------------------------------------------------------------
 * Runs on the host (main CAS thread). Listens for {type:"cas:call"}
 * messages from a Worker (app/plugin background worker) or a served
 * app's window, enforces permissions, executes the requested effect, and
 * replies with {type:"cas:result"}. This is the only place CAS.fs.modify
 * and CAS.notify actually touch disk / the Notification API.
 * -----------------------------------------------------------------------
 */

import { fs, PROTECTED_PREFIXES } from "./fs-manager.js";
import {
  PERMISSIONS,
  getGrantedPermissions,
  grantPermission,
  showRuntimePermissionPrompt,
} from "./permissions.js";
import { callPlugin } from "./bw-manager.js";
import {
  completeCasJob,
  createCasJob,
  failCasJob,
  getCasJob,
  listCasJobs,
  setCasJobStatus,
  setCasJobCancellable,
  stopCasJob,
  updateCasJob,
} from "./install-jobs.js";

// Legacy filesystem writes are capped individually; app-private writes
// instead share an approved per-app quota and evict their oldest files when necessary.
const MAX_WRITE_BYTES = 25 * 1024 * 1024;
const DEFAULT_APP_STORAGE_LIMIT = 5_000_000_000;
const MAX_APP_STORAGE_LIMIT = 100_000_000_000;
const appStorageWrites = new Map();
const scheduledPluginJobs = new Map();

/**
 * Wires up bidirectional messaging between the host and one source
 * (a Worker instance, or a served app's window/iframe). `kind` picks the
 * transport; everything else is identical. `origin` pins the exact
 * origin the app preview was served from — responses are only ever sent
 * there, never to "*", so a reply (which can carry file contents or a
 * plugin's api.js source) can't leak to wherever that window happens to
 * navigate next.
 */
export function attachBridge(source, { appId, appName, kind, origin }) {
  async function handleMessage(event) {
    const msg = event.data;
    if (!msg || msg.type !== "cas:call") return;
    if (kind === "window" && event.source !== source) return;

    const { callId, method, args } = msg;
    try {
      const result = await dispatch(appId, appName, method, args ?? []);
      respond({ type: "cas:result", callId, ok: true, result });
    } catch (err) {
      respond({ type: "cas:result", callId, ok: false, error: String(err?.message ?? err) });
    }
  }

  function respond(payload) {
    if (kind === "worker") source.postMessage(payload);
    else source.postMessage(payload, origin ?? "*");
  }

  const target = kind === "worker" ? source : window;
  target.addEventListener("message", handleMessage);
  return () => target.removeEventListener("message", handleMessage);
}

async function dispatch(appId, appName, method, args) {
  switch (method) {
    case "fs.modify":
      return handleFsModify(appId, appName, args[0], args[1]);
    case "fs.read":
      return handleAppStorageRead(appId, appName, args[0]);
    case "fs.list":
      return handleAppStorageList(appId, appName, args[0]);
    case "fs.requestUserSpaceAccess":
      return requestUserSpaceAccess(appId, appName);
    case "fs.writeUserSpace":
      return writeUserSpaceFile(appId, args[0], args[1], args[2]);
    case "fs.requestAppStorage":
      return requestAppStorage(appId, appName, args[0]);
    case "jobs.create":
      return createPluginJob(appId, appName, args[0]);
    case "jobs.update":
      return updatePluginJob(appId, args[0], args[1]);
    case "jobs.registerStopHandler":
      return registerPluginJobStopHandler(appId, args[0]);
    case "jobs.complete":
      return completePluginJob(appId, args[0], args[1]);
    case "jobs.fail":
      return failPluginJob(appId, args[0], args[1]);
    case "jobs.stop":
      return stopPluginJob(appId, args[0], args[1]);
    case "jobs.schedule":
      return schedulePluginJob(appId, appName, args[0]);
    case "notify":
      return handleNotify(appId, appName, args[0], args[1]);
    case "plugin.call":
      return callPlugin(args[0], args[1], args[2] ?? []);
    default:
      throw new Error(`Unknown CAS API method "${method}".`);
  }
}

async function handleFsModify(appId, appName, path, content) {
  if (typeof path !== "string" || !path.trim()) {
    throw new Error("CAS.fs.modify: path is required.");
  }
  const size = byteLength(content);
  const permissions = await getGrantedPermissions(appId);
  if (!permissions.has(PERMISSIONS.FILESYSTEM) ||
      permissions.has(PERMISSIONS.APP_STORAGE)) {
    if (appId.startsWith("plugin:")) {
      throw new Error("App-private storage is only available to apps.");
    }
    const appIdSafe = normalizeAppId(appId);
    await assertInstalledApp(appIdSafe);
    const segments = normalizePrivatePath(path);
    const allowed = permissions.has(PERMISSIONS.APP_STORAGE) ||
      await ensurePermission(appId, appName, PERMISSIONS.APP_STORAGE);
    if (!allowed) throw new Error("App storage permission denied.");
    if (size > await appStorageLimit(appIdSafe)) {
      throw new Error("This file is larger than the app's approved storage limit.");
    }
    return writeAppStorageFile(appId, path, content);
  }

  const segments = normalizePathSegments(path);
  if (isProtectedPath(segments)) {
    throw new Error(`CAS.fs.modify: "${path}" is a protected system path and cannot be modified by apps.`);
  }
  if (size > MAX_WRITE_BYTES) {
    throw new Error(`CAS.fs.modify: write of ${size} bytes exceeds the ${MAX_WRITE_BYTES}-byte limit.`);
  }
  const allowed = await ensurePermission(appId, appName, PERMISSIONS.FILESYSTEM);
  if (!allowed) throw new Error("Filesystem permission denied.");
  await fs.writeFile(segments, normalizeWriteContent(content));
  return { ok: true, path: segments.join("/") };
}

async function handleAppStorageRead(appId, appName, path) {
  if (appId.startsWith("plugin:")) {
    throw new Error("App-private storage is only available to apps.");
  }
  const appIdSafe = normalizeAppId(appId);
  await assertInstalledApp(appIdSafe);
  const segments = normalizePrivatePath(path);
  const allowed = await ensurePermission(appId, appName, PERMISSIONS.APP_STORAGE);
  if (!allowed) throw new Error("App storage permission denied.");
  const currentPath = appStoragePath(appIdSafe, segments);
  const current = await fs.readFile(currentPath);
  if (current) return current;
  const legacyPath = ["CAS", "apps", appIdSafe, ...segments];
  const legacy = await fs.readFile(legacyPath);
  if (legacy) {
    const dataDir = await fs.getDir(appStoragePath(appIdSafe));
    const currentSize = (await collectStorageFiles(dataDir))
      .reduce((total, entry) => total + entry.size, 0);
    if (currentSize + legacy.size <= await appStorageLimit(appIdSafe)) {
      await fs.writeFile(currentPath, legacy);
    }
  }
  return legacy;
}

async function handleAppStorageList(appId, appName, path = "") {
  if (appId.startsWith("plugin:")) {
    throw new Error("App-private storage is only available to apps.");
  }
  if (typeof path !== "string") throw new Error("A folder path must be a string.");
  const appIdSafe = normalizeAppId(appId);
  await assertInstalledApp(appIdSafe);
  const segments = path ? normalizePrivatePath(path) : [];
  const allowed = await ensurePermission(appId, appName, PERMISSIONS.APP_STORAGE);
  if (!allowed) throw new Error("App storage permission denied.");
  const currentPath = appStoragePath(appIdSafe, segments);
  await fs.getDir(currentPath);
  const current = await fs.listDirectory(currentPath);
  let legacy = [];
  try {
    legacy = await fs.listDirectory(["CAS", "apps", appIdSafe, ...segments]);
  } catch (error) {
    if (error.name !== "NotFoundError") throw error;
  }
  const names = new Set(current.map((entry) => entry.name));
  return [...current, ...legacy.filter((entry) => !names.has(entry.name))];
}

async function writeAppStorageFile(appId, path, content) {
  if (navigator.locks?.request) {
    return navigator.locks.request(`cas-app-storage:${appId}`, { mode: "exclusive" }, () =>
      writeAppStorageFileNow(appId, path, content)
    );
  }
  const previous = appStorageWrites.get(appId) ?? Promise.resolve();
  const write = () => writeAppStorageFileNow(appId, path, content);
  const current = previous.then(write, write);
  appStorageWrites.set(appId, current);
  try {
    return await current;
  } finally {
    if (appStorageWrites.get(appId) === current) appStorageWrites.delete(appId);
  }
}

async function writeAppStorageFileNow(appId, path, content) {
  const appIdSafe = normalizeAppId(appId);
  await assertInstalledApp(appIdSafe);
  const segments = normalizePrivatePath(path);
  const data = normalizeWriteContent(content);
  const incomingSize = byteLength(data);
  const dataDir = await fs.getDir(appStoragePath(appIdSafe));
  const files = await collectStorageFiles(dataDir);
  const targetPath = segments.join("/");
  const existing = files.find((entry) => entry.path === targetPath);
  const currentSize = files.reduce((total, entry) => total + entry.size, 0);
  const requiredBytes = Math.max(0, incomingSize - (existing?.size ?? 0));
  const deleted = [];
  let remainingSize = currentSize;
  const limit = await appStorageLimit(appIdSafe);
  if (incomingSize > limit) {
    throw new Error("This file is larger than the app's approved storage limit.");
  }
  for (const entry of files
    .filter((file) => file.path !== targetPath)
    .sort((a, b) => a.lastModified - b.lastModified)) {
    if (remainingSize + requiredBytes <= limit) break;
    await fs.removeEntry([...appStoragePath(appIdSafe), ...entry.path.split("/")]);
    remainingSize -= entry.size;
    deleted.push({ path: entry.path, size: entry.size });
  }

  if (remainingSize + requiredBytes > limit) {
    throw new Error("Not enough app storage is available for this write.");
  }
  await fs.writeFile([...appStoragePath(appIdSafe), ...segments], data);
  if (deleted.length) await recordStorageCleanup(appIdSafe, appName, deleted);
  return {
    ok: true,
    path: segments.join("/"),
    deleted,
  };
}

function appStoragePath(appId, segments = []) {
  return ["CAS", "apps", "storage", appId, ...segments];
}

async function appStorageLimit(appId) {
  const registry = await readAppsRegistry();
  const entry = registry.find((app) => app.appId === appId);
  const limit = Number(entry?.storageQuotaBytes);
  return Number.isSafeInteger(limit) && limit >= DEFAULT_APP_STORAGE_LIMIT
    ? Math.min(MAX_APP_STORAGE_LIMIT, limit)
    : DEFAULT_APP_STORAGE_LIMIT;
}

async function requestAppStorage(appId, appName, requestedBytes) {
  if (appId.startsWith("plugin:")) throw new Error("App storage allocation is only available to apps.");
  const appIdSafe = normalizeAppId(appId);
  await assertInstalledApp(appIdSafe);
  const granted = await ensurePermission(appId, appName, PERMISSIONS.APP_STORAGE);
  if (!granted) throw new Error("App storage permission denied.");
  const requested = Number(requestedBytes);
  if (!Number.isSafeInteger(requested) || requested <= 0 || requested > MAX_APP_STORAGE_LIMIT) {
    throw new Error("Request an app storage limit between 1 byte and 100 GB.");
  }
  const registry = await readAppsRegistry();
  const entry = registry.find((app) => app.appId === appIdSafe);
  if (!entry) throw new Error("This app is no longer installed.");
  const current = await appStorageLimit(appIdSafe);
  if (requested <= current) return { granted: true, limitBytes: current };
  const approved = await showStorageAllocationPrompt(appName, requested, current);
  if (!approved) return { granted: false, limitBytes: current };
  entry.storageQuotaBytes = approved;
  await writeAppsRegistry(registry);
  return { granted: true, limitBytes: approved };
}

function showStorageAllocationPrompt(appName, requestedBytes, currentBytes) {
  const requestedGb = Math.max(1, Math.ceil(requestedBytes / 1_000_000_000));
  const dialog = document.createElement("dialog");
  dialog.className = "cas-dialog";
  dialog.innerHTML = `
    <div class="cas-dialog__body">
      <h2 class="cas-dialog__title"></h2>
      <p class="cas-dialog__desc">Choose the maximum private storage limit for this app. This sets a limit; it does not reserve disk space.</p>
      <label class="cas-settings-inline">Storage limit in GB
        <input data-storage-limit type="number" min="5" max="100" step="1">
      </label>
      <p class="cas-settings-status" role="status"></p>
    </div>
    <div class="cas-dialog__actions">
      <button class="cas-btn cas-btn--text" data-action="cancel" type="button">Cancel</button>
      <button class="cas-btn cas-btn--filled" data-action="allow" type="button">Allow limit</button>
    </div>
  `;
  dialog.querySelector(".cas-dialog__title").textContent = `${appName} requests more storage`;
  const input = dialog.querySelector("[data-storage-limit]");
  const minimumGb = Math.max(5, Math.floor(currentBytes / 1_000_000_000) + 1, requestedGb);
  input.min = String(minimumGb);
  input.value = String(minimumGb);
  return new Promise((resolve) => {
    const finish = (value) => {
      dialog.close();
      dialog.remove();
      resolve(value);
    };
    dialog.addEventListener("click", (event) => {
      const action = event.target?.dataset?.action;
      if (action === "cancel") finish(null);
      if (action === "allow") {
        const gigabytes = Number(input.value);
        if (!Number.isInteger(gigabytes) || gigabytes < minimumGb || gigabytes > 100) {
          dialog.querySelector('[role="status"]').textContent = `Choose a whole number between ${minimumGb} and 100 GB.`;
          return;
        }
        finish(gigabytes * 1_000_000_000);
      }
    });
    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      finish(null);
    });
    document.body.append(dialog);
    dialog.showModal();
  });
}

async function readAppsRegistry() {
  const raw = await fs.readText(["CAS", "apps", "index.json"]);
  return raw ? JSON.parse(raw) : [];
}

async function writeAppsRegistry(registry) {
  await fs.writeFile(["CAS", "apps", "index.json"], JSON.stringify(registry, null, 2));
}

function createPluginJob(callerId, _appName, options = {}) {
  assertPluginCaller(callerId);
  const name = String(options?.name ?? "").trim();
  if (!name || name.length > 120) throw new Error("A job name of 1–120 characters is required.");
  return createCasJob({
    name,
    category: "plugin",
    ownerId: callerId,
    phase: String(options.phase || "Running"),
    detail: String(options.detail || ""),
  });
}

function updatePluginJob(callerId, jobId, update = {}) {
  assertPluginCaller(callerId);
  if (!jobId || !update || typeof update !== "object" || Array.isArray(update)) {
    throw new Error("CAS.jobs.update requires a job ID and update object.");
  }
  updateCasJob(jobId, callerId, {
    phase: update.phase,
    progress: update.progress,
    detail: update.detail,
  });
  return true;
}

function registerPluginJobStopHandler(callerId, jobId) {
  assertPluginCaller(callerId);
  assertJobOwner(jobId, callerId);
  setCasJobCancellable(jobId, callerId);
  return true;
}

function completePluginJob(callerId, jobId, detail) {
  assertPluginCaller(callerId);
  assertJobOwner(jobId, callerId);
  clearScheduledPluginJob(jobId);
  completeCasJob(jobId, callerId, detail);
  return true;
}

function failPluginJob(callerId, jobId, error) {
  assertPluginCaller(callerId);
  assertJobOwner(jobId, callerId);
  clearScheduledPluginJob(jobId);
  failCasJob(jobId, callerId, error);
  return true;
}

function stopPluginJob(callerId, jobId, detail) {
  assertPluginCaller(callerId);
  assertJobOwner(jobId, callerId);
  clearScheduledPluginJob(jobId);
  stopCasJob(jobId, callerId, detail);
  return true;
}

function schedulePluginJob(callerId, _appName, options = {}) {
  if (!callerId.startsWith("plugin:")) {
    throw new Error("Only plugins can schedule recurring jobs.");
  }
  const name = String(options?.name ?? "").trim();
  const method = String(options?.method ?? "").trim();
  const intervalMs = Number(options?.intervalMs);
  if (!name || name.length > 120 || !/^[a-zA-Z_$][\w$]*$/.test(method)) {
    throw new Error("A job name and plugin method are required.");
  }
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1000 || intervalMs > 86_400_000) {
    throw new Error("Scheduled job intervals must be between 1 second and 24 hours.");
  }
  const args = Array.isArray(options.args) ? options.args : [];
  const existing = listCasJobs().find((job) =>
    job.ownerId === callerId &&
    job.category === "scheduled" &&
    job.name === name &&
    job.method === method &&
    job.intervalMs === intervalMs &&
    job.status === "scheduled"
  );
  const jobId = existing?.id ?? createCasJob({
    name,
    category: "scheduled",
    ownerId: callerId,
    phase: "Scheduled",
    status: "scheduled",
    intervalMs,
    method,
  });
  clearScheduledPluginJob(jobId);
  const timer = setInterval(async () => {
    const currentJob = getCasJob(jobId);
    if (!currentJob || !["scheduled", "running"].includes(currentJob.status)) {
      clearScheduledPluginJob(jobId);
      return;
    }
    if (currentJob.status === "running") return;
    setCasJobStatus(jobId, callerId, "running", "Running");
    try {
      await callPlugin(callerId.slice("plugin:".length), method, args);
      if (getCasJob(jobId)?.status === "running") {
        setCasJobStatus(jobId, callerId, "scheduled", "Scheduled", `Next run in ${Math.round(intervalMs / 1000)}s.`);
      }
    } catch (error) {
      clearScheduledPluginJob(jobId);
      failCasJob(jobId, callerId, error);
    }
  }, intervalMs);
  scheduledPluginJobs.set(jobId, { timer, ownerId: callerId });
  return jobId;
}

function clearScheduledPluginJob(jobId) {
  const scheduled = scheduledPluginJobs.get(jobId);
  if (!scheduled) return;
  clearInterval(scheduled.timer);
  scheduledPluginJobs.delete(jobId);
}

function assertJobOwner(jobId, callerId) {
  if (getCasJob(jobId)?.ownerId !== callerId) {
    throw new Error("This job does not belong to the calling app or plugin.");
  }
}

function assertPluginCaller(callerId) {
  if (!callerId.startsWith("plugin:")) {
    throw new Error("CAS.jobs is currently available to plugin workers only.");
  }
}

export function stopScheduledJobsForOwner(ownerId) {
  for (const [jobId, scheduled] of scheduledPluginJobs) {
    if (scheduled.ownerId !== ownerId) continue;
    clearScheduledPluginJob(jobId);
    stopCasJob(jobId, ownerId, "Plugin background service stopped.");
  }
}

export function stopScheduledPluginJob(jobId) {
  const job = getCasJob(jobId);
  if (!job || job.category !== "scheduled") {
    throw new Error("This is not a scheduled plugin job.");
  }
  assertJobOwner(jobId, job.ownerId);
  clearScheduledPluginJob(jobId);
  stopCasJob(jobId, job.ownerId, "Stopped in CAS Settings.");
}

async function collectStorageFiles(dir, prefix = "") {
  const files = [];
  for await (const [name, handle] of dir.entries()) {
    const path = prefix ? `${prefix}/${name}` : name;
    if (handle.kind === "directory") {
      files.push(...await collectStorageFiles(handle, path));
    } else {
      const file = await handle.getFile();
      files.push({ path, size: file.size, lastModified: file.lastModified });
    }
  }
  return files;
}

async function recordStorageCleanup(appId, appName, deleted) {
  const path = ["CAS", "apps", "storage-cleanup.json"];
  const raw = await fs.readText(path);
  const events = raw ? JSON.parse(raw) : [];
  const event = {
    appId,
    appName,
    deleted,
    removedAt: new Date().toISOString(),
  };
  await fs.writeFile(path, JSON.stringify([event, ...events].slice(0, 100), null, 2));
  if (typeof BroadcastChannel === "function") {
    const channel = new BroadcastChannel("cas-storage-events");
    channel.postMessage({ type: "cleanup", appId });
    channel.close();
  }
  if ("Notification" in window && Notification.permission === "granted") {
    new Notification("CAS app storage cleanup", {
      body: `${appName}: removed ${deleted.map((entry) => entry.path).join(", ")} to stay within its approved storage limit.`,
    });
  }
}

async function requestUserSpaceAccess(appId, appName) {
  if (appId.startsWith("plugin:")) {
    throw new Error("User-space folder access is only available to apps.");
  }
  const appIdSafe = normalizeAppId(appId);
  const selected = await showUserSpacePicker(appName);
  if (!selected) return null;

  const raw = await fs.readText(["CAS", "apps", "index.json"]);
  const registry = raw ? JSON.parse(raw) : [];
  const entry = registry.find((app) => (app.appId ?? app.name) === appIdSafe);
  if (!entry) throw new Error("This app is no longer installed.");
  entry.permissions = [...new Set([...(entry.permissions ?? []), PERMISSIONS.USERSPACE_WRITE])];
  entry.userSpaceAccess = [...new Set([...(entry.userSpaceAccess ?? []), selected])];
  await fs.writeFile(["CAS", "apps", "index.json"], JSON.stringify(registry, null, 2));
  return selected;
}

async function showUserSpacePicker(appName) {
  const dialog = document.createElement("dialog");
  dialog.className = "cas-dialog cas-folder-picker";
  dialog.innerHTML = `
    <div class="cas-dialog__body">
      <h2 class="cas-dialog__title"></h2>
      <p class="cas-dialog__desc">Choose a folder in casf/CAS/userspace that this app may write to.</p>
      <div class="cas-folder-picker__path"></div>
      <div class="cas-folder-picker__entries"></div>
      <p class="cas-settings-status" role="status"></p>
    </div>
    <div class="cas-dialog__actions">
      <button class="cas-btn cas-btn--text" data-action="cancel" type="button">Cancel</button>
      <button class="cas-btn cas-btn--filled" data-action="select" type="button">Allow this folder</button>
    </div>
  `;
  dialog.querySelector(".cas-dialog__title").textContent = `${appName} requests folder access`;
  const pathLabel = dialog.querySelector(".cas-folder-picker__path");
  const entriesContainer = dialog.querySelector(".cas-folder-picker__entries");
  const status = dialog.querySelector('[role="status"]');
  let path = [];
  let settled = false;

  return new Promise((resolve) => {
    const finish = (value) => {
      if (settled) return;
      settled = true;
      dialog.close();
      dialog.remove();
      resolve(value);
    };
    const render = async () => {
      pathLabel.textContent = `CAS/userspace/${path.join("/")}`;
      entriesContainer.replaceChildren();
      if (path.length) {
        const up = document.createElement("button");
        up.type = "button";
        up.className = "cas-folder-picker__entry";
        up.textContent = "↑ ..";
        up.addEventListener("click", () => {
          path.pop();
          render().catch((error) => { status.textContent = error.message; });
        });
        entriesContainer.append(up);
      }
      try {
        const folders = (await fs.listDirectory(["CAS", "userspace", ...path]))
          .filter((entry) => entry.kind === "directory");
        folders.forEach((folder) => {
          const button = document.createElement("button");
          button.type = "button";
          button.className = "cas-folder-picker__entry";
          button.textContent = `Folder: ${folder.name}`;
          button.addEventListener("click", () => {
            path.push(folder.name);
            render().catch((error) => { status.textContent = error.message; });
          });
          entriesContainer.append(button);
        });
        if (!folders.length) {
          const empty = document.createElement("p");
          empty.textContent = "No subfolders here.";
          entriesContainer.append(empty);
        }
        status.textContent = "";
      } catch (error) {
        status.textContent = `Couldn't list this folder: ${error.message}`;
      }
    };
    dialog.addEventListener("click", (event) => {
      const action = event.target?.dataset?.action;
      if (action === "cancel") finish(null);
      if (action === "select") finish(path.join("/"));
    });
    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      finish(null);
    });
    document.body.append(dialog);
    dialog.showModal();
    render();
  });
}

async function writeUserSpaceFile(appId, folderPath, filePath, content) {
  if (appId.startsWith("plugin:")) {
    throw new Error("User-space folder access is only available to apps.");
  }
  const appIdSafe = normalizeAppId(appId);
  const folder = folderPath === "" ? "" : normalizePrivatePath(folderPath).join("/");
  const relative = normalizePrivatePath(filePath);
  const raw = await fs.readText(["CAS", "apps", "index.json"]);
  const registry = raw ? JSON.parse(raw) : [];
  const entry = registry.find((app) => (app.appId ?? app.name) === appIdSafe);
  if (!entry?.permissions?.includes(PERMISSIONS.USERSPACE_WRITE) ||
      !entry.userSpaceAccess?.includes(folder)) {
    throw new Error("The app has not been granted access to that userspace folder.");
  }
  const path = ["CAS", "userspace", ...(folder ? folder.split("/") : []), ...relative];
  const data = normalizeWriteContent(content);
  if (byteLength(data) > MAX_WRITE_BYTES) {
    throw new Error(`CAS.fs.writeUserSpace: writes are limited to ${MAX_WRITE_BYTES} bytes.`);
  }
  await fs.writeFile(path, data);
  return { ok: true, path: path.join("/") };
}

function normalizeAppId(appId) {
  const id = String(appId).replace(/^plugin:/, "");
  if (!/^[a-z0-9-]+$/.test(id)) throw new Error("Invalid app storage identifier.");
  return id;
}

async function assertInstalledApp(appId) {
  const raw = await fs.readText(["CAS", "apps", "index.json"]);
  const registry = raw ? JSON.parse(raw) : [];
  if (!registry.some((entry) => entry.type === "offline" && entry.appId === appId)) {
    throw new Error("This app is not installed.");
  }
}

function normalizePrivatePath(path) {
  if (typeof path !== "string" || !path.trim()) {
    throw new Error("A file path is required.");
  }
  const segments = path.replace(/\\/g, "/").split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new Error("Paths must stay inside the app's granted folder.");
  }
  return segments;
}

function normalizeWriteContent(content) {
  if (content == null) return "";
  if (typeof content === "string" || content instanceof Blob ||
      content instanceof ArrayBuffer || ArrayBuffer.isView(content)) return content;
  return JSON.stringify(content);
}

async function handleNotify(appId, appName, title, desc) {
  const allowed = await ensurePermission(appId, appName, PERMISSIONS.NOTIF);
  if (!allowed) throw new Error("Notification permission denied.");

  if (!("Notification" in window) || Notification.permission !== "granted") {
    throw new Error("CAS itself does not have OS notification permission.");
  }
  // Notification title/body render as plain text in the OS's own
  // notification UI (never interpreted as markup), so no escaping is
  // needed here the way it is for anything landing in a dialog's innerHTML.
  new Notification(String(title ?? appName), { body: String(desc ?? "") });
  return { ok: true };
}

/**
 * Splits a path into clean segments and collapses "." / ".." so a caller
 * can't climb out of casf with a path like "../../etc/passwd" or land
 * back inside a protected tree via "CAS/apps/../apis/plugins/x/api.js".
 * Anything that still tries to climb above casf root after normalizing
 * is rejected outright rather than being clamped, since clamping could
 * silently redirect the write somewhere the caller didn't intend.
 */
function normalizePathSegments(path) {
  const out = [];
  for (const raw of String(path).split("/")) {
    const segment = raw.trim();
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (out.length === 0) {
        throw new Error("CAS.fs.modify: path escapes the CAS storage root.");
      }
      out.pop();
      continue;
    }
    out.push(segment);
  }
  if (out.length === 0) {
    throw new Error("CAS.fs.modify: path is required.");
  }
  return out;
}

/** The entire CAS/ tree is CAS-owned and immutable via the app permission API — see PROTECTED_PREFIXES. */
function isProtectedPath(segments) {
  const normalized = segments.join("/");
  return PROTECTED_PREFIXES.some(
    (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`)
  );
}

function byteLength(content) {
  if (content == null) return 0;
  if (content instanceof Blob) return content.size;
  if (content instanceof ArrayBuffer) return content.byteLength;
  if (ArrayBuffer.isView(content)) return content.byteLength;
  return new Blob([typeof content === "string" ? content : JSON.stringify(content)]).size;
}

/**
 * Declared-at-install permissions are granted silently. Anything an app
 * didn't declare gets a one-off runtime consent prompt instead, and the
 * answer is remembered for next time.
 */
async function ensurePermission(appId, appName, permission) {
  const granted = await getGrantedPermissions(appId);
  if (granted.has(permission)) return true;

  const allow = await showRuntimePermissionPrompt(appName, permission);
  if (allow) await grantPermission(appId, permission);
  return allow;
}
