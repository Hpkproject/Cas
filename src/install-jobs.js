const STORAGE_KEY = "cas.install-jobs.v1";
const CHANNEL_NAME = "cas-install-jobs";
const DOWNLOAD_CACHE_NAME = "cas-install-downloads-v1";
const MAX_JOBS = 200;
const listeners = new Set();
const downloadListeners = new Set();
const channel = typeof BroadcastChannel === "function"
  ? new BroadcastChannel(CHANNEL_NAME)
  : null;

function downloadUrl(jobId, suffix) {
  return new URL(`../__cas_downloads/${encodeURIComponent(jobId)}/${suffix}`, import.meta.url);
}

function downloadManifestRequest(jobId) {
  return new Request(downloadUrl(jobId, "manifest"));
}

function downloadChunkRequest(jobId, index) {
  return new Request(downloadUrl(jobId, `chunk/${index}`));
}

async function readDownloadManifests() {
  const cache = await caches.open(DOWNLOAD_CACHE_NAME);
  const jobs = [];
  for (const request of await cache.keys()) {
    if (!new URL(request.url).pathname.endsWith("/manifest")) continue;
    const response = await cache.match(request);
    if (response) jobs.push(await response.json());
  }
  return { cache, jobs };
}

function readJobs() {
  try {
    const jobs = JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]");
    return Array.isArray(jobs) ? jobs : [];
  } catch (error) {
    console.error("[CAS] could not read installation status:", error);
    return [];
  }
}

function publish(jobs) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(jobs.slice(0, MAX_JOBS)));
  } catch (error) {
    console.error("[CAS] could not save installation status:", error);
  }
  channel?.postMessage({ type: "change" });
  listeners.forEach((listener) => listener(readJobs()));
}

export function listInstallJobs() {
  return readJobs();
}

export function subscribeToInstallJobs(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function subscribeToBackgroundDownloadComplete(listener) {
  downloadListeners.add(listener);
  return () => downloadListeners.delete(listener);
}

export async function startBackgroundDownload({ jobId, name, url, filename, catalogId }) {
  if (!("serviceWorker" in navigator)) {
    throw new Error("Background downloads require a service worker.");
  }
  const persistence = navigator.storage?.persist?.();
  const registration = await navigator.serviceWorker.ready;
  const worker = registration.active ?? navigator.serviceWorker.controller;
  if (!worker) throw new Error("CAS's service worker is not active yet. Try again shortly.");
  if (persistence && !(await persistence)) {
    console.warn("[CAS] browser did not grant persistent storage for the package download.");
  }

  await new Promise((resolve, reject) => {
    const channel = new MessageChannel();
    const timeout = window.setTimeout(() => {
      channel.port1.close();
      reject(new Error("CAS did not start the background download."));
    }, 10000);
    channel.port1.addEventListener("message", (event) => {
      window.clearTimeout(timeout);
      channel.port1.close();
      if (event.data?.type === "cas:download-started") resolve();
      else reject(new Error(event.data?.error || "CAS could not start the background download."));
    }, { once: true });
    channel.port1.start();
    try {
      worker.postMessage({
        type: "cas:start-background-download",
        job: { jobId, name, url, filename, catalogId },
      }, [channel.port2]);
    } catch (error) {
      window.clearTimeout(timeout);
      channel.port1.close();
      reject(error);
    }
  });
}

export async function listBackgroundDownloadJobs() {
  const { jobs } = await readDownloadManifests();
  return jobs.filter((job) =>
    (job.state === "downloading" || job.state === "paused") &&
    job.pauseReason !== "user"
  );
}

export async function listManagedDownloads() {
  const { jobs } = await readDownloadManifests();
  return jobs.filter((job) =>
    job.state === "downloading" || job.state === "paused" || job.state === "complete"
  );
}

export async function pauseBackgroundDownload(jobId) {
  await sendDownloadCommand("cas:pause-background-download", jobId);
  const { jobs } = await readDownloadManifests();
  const download = jobs.find((entry) => entry.jobId === jobId);
  if (download?.state === "paused") pauseInstallJob(jobId, download.error || "Paused by user.");
}

export async function resumeBackgroundDownload(jobId) {
  const { jobs } = await readDownloadManifests();
  const job = jobs.find((entry) => entry.jobId === jobId);
  if (!job || job.state !== "paused") {
    throw new Error("This download is not paused.");
  }
  resumeInstallJob(jobId);
  try {
    await startBackgroundDownload(job);
  } catch (error) {
    pauseInstallJob(jobId, error);
    throw error;
  }
}

export async function deleteBackgroundDownload(jobId) {
  await sendDownloadCommand("cas:delete-background-download", jobId);
  removeInstallJob(jobId);
}

async function sendDownloadCommand(type, jobId) {
  if (!("serviceWorker" in navigator)) {
    throw new Error("Download controls require a service worker.");
  }
  const registration = await navigator.serviceWorker.ready;
  const worker = registration.active ?? navigator.serviceWorker.controller;
  if (!worker) throw new Error("CAS's service worker is not active yet. Try again shortly.");

  await new Promise((resolve, reject) => {
    const channel = new MessageChannel();
    const timeout = window.setTimeout(() => {
      channel.port1.close();
      reject(new Error("CAS did not respond to the download command."));
    }, 30000);
    channel.port1.addEventListener("message", (event) => {
      window.clearTimeout(timeout);
      channel.port1.close();
      if (event.data?.type === "cas:download-command-complete") resolve();
      else reject(new Error(event.data?.error || "CAS could not update this download."));
    }, { once: true });
    channel.port1.start();
    try {
      worker.postMessage({ type, jobId }, [channel.port2]);
    } catch (error) {
      window.clearTimeout(timeout);
      channel.port1.close();
      reject(error);
    }
  });
}

export async function listDownloadedPackages() {
  const { jobs } = await readDownloadManifests();
  return jobs.filter((job) => job.state === "complete");
}

export async function readDownloadedPackage(jobId) {
  const cache = await caches.open(DOWNLOAD_CACHE_NAME);
  const manifestResponse = await cache.match(downloadManifestRequest(jobId));
  if (!manifestResponse) return null;
  const manifest = await manifestResponse.json();
  if (manifest.state !== "complete") return null;

  let file;
  if (manifest.mode === "full") {
    const response = await cache.match(downloadUrl(jobId, "full").href);
    if (!response) return null;
    file = new File([await response.blob()], manifest.filename, { type: "application/octet-stream" });
  } else {
    if (manifest.mode !== "ranges") {
      throw new Error("Unknown cached package download format.");
    }
    const count = Math.ceil(manifest.totalBytes / manifest.chunkSize);
    if (manifest.totalBytes <= 64 * 1024 * 1024) {
      const parts = [];
      for (let index = 0; index < count; index += 1) {
        const response = await cache.match(downloadChunkRequest(jobId, index));
        if (!response) throw new Error(`Downloaded package is missing chunk ${index + 1} of ${count}.`);
        const expectedSize = Math.min(manifest.chunkSize, manifest.totalBytes - index * manifest.chunkSize);
        if (Number(response.headers.get("X-CAS-Chunk-Length")) !== expectedSize) {
          throw new Error(`Downloaded package chunk ${index + 1} has an invalid size.`);
        }
        parts.push(await response.blob());
      }
      file = new File(parts, manifest.filename, { type: "application/octet-stream" });
    } else {
      file = new CachedPackageFile(cache, manifest);
    }
  }
  if (file.size !== manifest.totalBytes) {
    throw new Error(`Downloaded package size mismatch: expected ${manifest.totalBytes} bytes, found ${file.size}.`);
  }
  return {
    file,
    name: manifest.name,
    sourceUrl: manifest.url,
    filename: manifest.filename,
  };
}

class CachedPackageFile {
  constructor(cache, manifest) {
    this.cache = cache;
    this.manifest = manifest;
    this.size = manifest.totalBytes;
    this.name = manifest.filename;
    this.type = "application/octet-stream";
  }

  slice(start = 0, end = this.size) {
    const from = normalizeSliceIndex(start, this.size);
    const to = Math.max(from, normalizeSliceIndex(end, this.size));
    return new CachedPackageSlice(this.cache, this.manifest, from, to);
  }
}

class CachedPackageSlice {
  constructor(cache, manifest, start, end) {
    this.cache = cache;
    this.manifest = manifest;
    this.start = start;
    this.end = end;
    this.size = end - start;
    this.type = "application/octet-stream";
  }

  async blob() {
    const { cache, manifest, start, end } = this;
    const parts = [];
    const firstChunk = Math.floor(start / manifest.chunkSize);
    const lastChunk = Math.ceil(end / manifest.chunkSize);
    for (let index = firstChunk; index < lastChunk; index += 1) {
      const response = await cache.match(downloadChunkRequest(manifest.jobId, index));
      const expectedSize = Math.min(manifest.chunkSize, manifest.totalBytes - index * manifest.chunkSize);
      if (!response || Number(response.headers.get("X-CAS-Chunk-Length")) !== expectedSize) {
        throw new Error(`Downloaded package chunk ${index + 1} is missing or invalid.`);
      }
      const chunk = await response.blob();
      if (chunk.size !== expectedSize) {
        throw new Error(`Downloaded package chunk ${index + 1} has an invalid size.`);
      }
      const chunkStart = index * manifest.chunkSize;
      parts.push(
        chunk.slice(
          Math.max(start, chunkStart) - chunkStart,
          Math.min(end, chunkStart + expectedSize) - chunkStart
        )
      );
    }
    return new Blob(parts, { type: this.type });
  }

  async arrayBuffer() {
    return (await this.blob()).arrayBuffer();
  }

  async text() {
    return (await this.blob()).text();
  }

  stream() {
    let reader;
    return new ReadableStream({
      start: async (controller) => {
        try {
          reader = (await this.blob()).stream().getReader();
        } catch (error) {
          controller.error(error);
        }
      },
      pull: async (controller) => {
        if (!reader) return;
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      },
      cancel: (reason) => reader?.cancel(reason),
    });
  }
}

function normalizeSliceIndex(value, size) {
  const index = Number(value);
  if (!Number.isFinite(index)) return 0;
  const integer = Math.trunc(index);
  return Math.min(size, Math.max(0, integer < 0 ? size + integer : integer));
}

export async function deleteDownloadedPackage(jobId) {
  const cache = await caches.open(DOWNLOAD_CACHE_NAME);
  const prefix = downloadUrl(jobId, "").pathname;
  for (const request of await cache.keys()) {
    if (new URL(request.url).pathname.startsWith(prefix)) await cache.delete(request);
  }
}

export function createInstallJob(name, phase = "Waiting to start", metadata = {}) {
  const job = {
    id: crypto.randomUUID(),
    name: String(name),
    category: "install",
    phase,
    status: "running",
    progress: null,
    detail: "",
    startedAt: Date.now(),
    updatedAt: Date.now(),
    ...metadata,
  };
  publish([job, ...readJobs()]);
  return job.id;
}

export function createCasJob({ name, category = "plugin", ownerId = "", phase = "Starting", status = "running", ...metadata }) {
  const now = Date.now();
  const job = {
    id: crypto.randomUUID(),
    name: String(name || "Background job"),
    category,
    ownerId,
    phase,
    status,
    progress: null,
    detail: "",
    startedAt: status === "running" ? now : null,
    updatedAt: now,
    ...metadata,
  };
  publish([job, ...readJobs()]);
  return job.id;
}

export function updateCasJob(id, ownerId, { phase, progress, detail, status } = {}) {
  updateJob(id, (job) => {
    if (job.ownerId !== ownerId || !["running", "scheduled"].includes(job.status)) return job;
    return {
      ...job,
      ...(phase !== undefined ? { phase: String(phase) } : {}),
      ...(Number.isFinite(progress) ? { progress: Math.max(0, Math.min(100, progress)) } : {}),
      ...(detail !== undefined ? { detail: String(detail) } : {}),
      ...(status !== undefined ? { status } : {}),
    };
  });
}

export function setCasJobCancellable(id, ownerId) {
  updateOwnedJob(id, ownerId, (job) => ({ ...job, canStop: true }));
}

export function completeCasJob(id, ownerId, detail = "Completed") {
  updateOwnedJob(id, ownerId, (job) => ({
    ...job,
    phase: "Completed",
    status: "complete",
    progress: 100,
    detail: String(detail),
  }));
}

export function failCasJob(id, ownerId, error) {
  updateOwnedJob(id, ownerId, (job) => ({
    ...job,
    phase: "Failed",
    status: "failed",
    detail: String(error?.message ?? error),
  }));
}

export function stopCasJob(id, ownerId, detail = "Stopped") {
  updateOwnedJob(id, ownerId, (job) => ({
    ...job,
    phase: "Stopped",
    status: "stopped",
    detail: String(detail),
  }));
}

export function setCasJobStatus(id, ownerId, status, phase, detail = "") {
  updateOwnedJob(id, ownerId, (job) => ({
    ...job,
    status,
    phase,
    detail: String(detail),
  }));
}

export function listCasJobs() {
  return readJobs();
}

export function getCasJob(id) {
  return readJobs().find((job) => job.id === id) ?? null;
}

export function subscribeToCasJobs(listener) {
  return subscribeToInstallJobs(listener);
}

export function ensureInstallJob(id, name, metadata = {}) {
  const jobs = readJobs();
  const existing = jobs.find((job) => job.id === id);
  if (existing) return existing;
  const now = Date.now();
  const job = {
    id,
    name: String(name),
    category: "install",
    phase: "Resuming download",
    status: "running",
    progress: null,
    detail: "",
    startedAt: now,
    updatedAt: now,
    ...metadata,
  };
  publish([job, ...jobs]);
  return job;
}

export function updateInstallJob(id, phase, progress = null, detail = "") {
  updateJob(id, (job) => ({
    ...job,
    phase,
    status: "running",
    progress: Number.isFinite(progress) ? Math.max(0, Math.min(100, progress)) : null,
    detail: String(detail),
  }));
}

export function completeInstallJob(id, detail = "Complete") {
  updateJob(id, (job) => ({
    ...job,
    phase: "Installed",
    status: "complete",
    progress: 100,
    detail,
  }));
}

export function failInstallJob(id, error) {
  updateJob(id, (job) => ({
    ...job,
    phase: "Installation failed",
    status: "failed",
    detail: String(error?.message ?? error),
  }));
}

export function pauseInstallJob(id, error) {
  updateJob(id, (job) => ({
    ...job,
    phase: "Download paused",
    status: "paused",
    detail: String(error?.message ?? error),
  }));
}

export function resumeInstallJob(id) {
  updateJob(id, (job) => ({
    ...job,
    phase: "Resuming download",
    status: "running",
    detail: "",
  }));
}

export function cancelInstallJob(id) {
  updateJob(id, (job) => ({
    ...job,
    phase: "Cancelled",
    status: "cancelled",
    detail: "",
  }));
}

export function removeInstallJob(id) {
  publish(readJobs().filter((job) => job.id !== id));
}

function updateJob(id, transform) {
  const jobs = readJobs();
  const index = jobs.findIndex((job) => job.id === id);
  if (index < 0) return;
  jobs[index] = { ...transform(jobs[index]), updatedAt: Date.now() };
  publish(jobs);
}

function updateOwnedJob(id, ownerId, transform) {
  const job = readJobs().find((entry) => entry.id === id);
  if (!job || job.ownerId !== ownerId) {
    throw new Error("This job does not belong to the calling app or plugin.");
  }
  updateJob(id, transform);
}

window.addEventListener("storage", (event) => {
  if (event.key === STORAGE_KEY) listeners.forEach((listener) => listener(readJobs()));
});
channel?.addEventListener("message", () => {
  listeners.forEach((listener) => listener(readJobs()));
});

navigator.serviceWorker?.addEventListener("message", (event) => {
  const message = event.data;
  if (!message?.jobId) return;
  if (message.type === "cas:download-progress") {
    updateInstallJob(message.jobId, message.phase, message.progress, message.detail);
  } else if (message.type === "cas:download-paused") {
    pauseInstallJob(message.jobId, message.error);
  } else if (message.type === "cas:download-failed") {
    failInstallJob(message.jobId, message.error);
  } else if (message.type === "cas:download-complete") {
    updateInstallJob(message.jobId, "Download complete", 100, message.detail);
    downloadListeners.forEach((listener) => listener(message));
  } else if (message.type === "cas:download-deleted") {
    removeInstallJob(message.jobId);
  }
});
