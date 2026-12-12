/**
 * CAS Settings, mounted in its own CAS window.
 */
import {
  PERMISSIONS,
  PERMISSION_COPY,
  listPermissionSubjects,
  grantPermission,
  revokePermission,
  escapeHtml,
} from "./permissions.js";
import { checkAllForUpdates, applyUpdate } from "./update-checker.js";
import {
  stopAppWorker,
  stopPluginWorker,
  requestPluginJobStop,
  syncAppWorkerState,
} from "./bw-manager.js";
import { stopScheduledPluginJob } from "./cas-perms-bridge.js";
import { uninstallApp, uninstallPlugin } from "./uninstall.js";
import { fs } from "./fs-manager.js";
import { announceAppRegistryChange } from "./app-registry-events.js";
import {
  deleteBackgroundDownload,
  listManagedDownloads,
  listInstallJobs,
  pauseBackgroundDownload,
  removeInstallJob,
  resumeBackgroundDownload,
  stopCasJob,
  subscribeToInstallJobs,
} from "./install-jobs.js";

const PREFERENCES_KEY = "cas.preferences.v1";
const CAS_SHELL_VERSION = "1.0.0";
const PROFILE_MARKS = ["C", "A", "B", "M", "S", "R"];
const JXO_SDK_URL = "https://jxoj.github.io/Jxo/sdk.js";
const JXO_TRUSTED_SITES_URL = "https://jxoj.github.io/Jxo/ts.json";
const DEFAULT_PREFERENCES = {
  displayName: "CAS user",
  profileIcon: "C",
  theme: "dark",
  accent: "sky",
  wallpaper: "aurora",
  customWallpaper: "",
  cursor: "default",
  lockOnLaunch: false,
};
const ACCENTS = {
  sky: "#a8c7fa",
  violet: "#d0bcff",
  coral: "#ffb4ab",
  lime: "#c3cf98",
};
const WALLPAPERS = {
  aurora: "radial-gradient(ellipse at 68% 0%, rgba(35, 115, 145, .27), transparent 39%), radial-gradient(ellipse at 12% 88%, rgba(81, 69, 135, .23), transparent 42%)",
  midnight: "radial-gradient(ellipse at 78% 12%, rgba(74, 82, 145, .36), transparent 44%), radial-gradient(ellipse at 12% 100%, rgba(29, 68, 96, .24), transparent 43%)",
  sunset: "radial-gradient(ellipse at 70% 0%, rgba(161, 75, 96, .31), transparent 42%), radial-gradient(ellipse at 12% 95%, rgba(154, 104, 49, .24), transparent 45%)",
  meadow: "radial-gradient(ellipse at 76% 0%, rgba(54, 126, 91, .3), transparent 43%), radial-gradient(ellipse at 10% 100%, rgba(60, 86, 125, .24), transparent 45%)",
};
const CAS_CHANGELOG = [
  {
    version: CAS_SHELL_VERSION,
    changes: [
      "Launch installed apps directly from CAS storage, including nested game pages and their assets.",
      "Manage resumable downloads, installs, and background work from Jobs.",
      "Review app permissions and keep private app data in per-app storage.",
    ],
  },
];
const SECTIONS = [
  { id: "apps", label: "Apps", group: "System", icon: '<svg viewBox="0 0 24 24"><rect x="4" y="4" width="6" height="6" rx="1"/><rect x="14" y="4" width="6" height="6" rx="1"/><rect x="4" y="14" width="6" height="6" rx="1"/><rect x="14" y="14" width="6" height="6" rx="1"/></svg>', summary: "Installed apps, updates and uninstall controls", keywords: "applications installed update store" },
  { id: "downloads", label: "Jobs", group: "System", icon: '<svg viewBox="0 0 24 24"><path d="M12 3v12m-5-5 5 5 5-5M4 20h16"/></svg>', summary: "Running jobs, downloads, installs and history", keywords: "install progress downloads storage jobs background services" },
  { id: "accounts", label: "Accounts", group: "Personal", icon: '<svg viewBox="0 0 24 24"><circle cx="12" cy="8" r="3.5"/><path d="M5 20a7 7 0 0 1 14 0"/></svg>', summary: "Your local profile and JXO account backup", keywords: "profile user name jxo sign in backup" },
  { id: "personalization", label: "Personalization", group: "Personal", icon: '<svg viewBox="0 0 24 24"><path d="M4 7h9m4 0h3M4 17h3m4 0h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/></svg>', summary: "Theme, wallpaper, accent color and cursor", keywords: "appearance wallpaper color theme cursor" },
  { id: "permissions", label: "Permissions", group: "Privacy", icon: '<svg viewBox="0 0 24 24"><path d="M12 3 19 6v5c0 4.5-2.8 7.8-7 10-4.2-2.2-7-5.5-7-10V6l7-3Z"/><path d="m9 12 2 2 4-4"/></svg>', summary: "Expand apps and enable or disable permissions", keywords: "permissions privacy security access apps plugins" },
  { id: "privacy", label: "Privacy & security", group: "Privacy", icon: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5"/><path d="M12 11v5m0-8h.01"/></svg>', summary: "CAS screen lock and privacy options", keywords: "privacy security lock screen" },
  { id: "about", label: "About CAS", group: "About", icon: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5"/><path d="M12 11v5m0-8h.01"/></svg>', summary: "Version and storage information", keywords: "version about help" },
];

let jxoScriptPromise;

export function readPreferences() {
  try {
    const stored = JSON.parse(localStorage.getItem(PREFERENCES_KEY) || "{}");
    return {
      ...DEFAULT_PREFERENCES,
      ...stored,
      displayName: typeof stored.displayName === "string" ? stored.displayName : DEFAULT_PREFERENCES.displayName,
      profileIcon: PROFILE_MARKS.includes(stored.profileIcon) ? stored.profileIcon : DEFAULT_PREFERENCES.profileIcon,
      theme: ["dark", "light", "system"].includes(stored.theme) ? stored.theme : DEFAULT_PREFERENCES.theme,
      accent: Object.hasOwn(ACCENTS, stored.accent) ? stored.accent : DEFAULT_PREFERENCES.accent,
      wallpaper: [...Object.keys(WALLPAPERS), "custom"].includes(stored.wallpaper) ? stored.wallpaper : DEFAULT_PREFERENCES.wallpaper,
      customWallpaper: typeof stored.customWallpaper === "string" ? stored.customWallpaper : "",
      cursor: ["default", "crosshair", "pointer", "grab", "cell", "help"].includes(stored.cursor) ? stored.cursor : "default",
      lockOnLaunch: stored.lockOnLaunch === true,
    };
  } catch (error) {
    console.error("[CAS] could not read preferences:", error);
    return { ...DEFAULT_PREFERENCES };
  }
}

export { PREFERENCES_KEY };

export function applyPreferences(ownerDocument = document) {
  const preferences = readPreferences();
  const html = ownerDocument.documentElement;
  html.dataset.casTheme = preferences.theme;
  html.dataset.casCursor = preferences.cursor;
  html.style.setProperty("--color-primary", ACCENTS[preferences.accent]);
  html.style.setProperty("--color-primary-strong", ACCENTS[preferences.accent]);
  const wallpaper = preferences.wallpaper === "custom" && /^data:image\/(?:png|jpeg|webp);base64,/.test(preferences.customWallpaper)
    ? `url("${preferences.customWallpaper}")`
    : WALLPAPERS[preferences.wallpaper] ?? WALLPAPERS.aurora;
  html.style.setProperty("--cas-wallpaper", wallpaper);
}

export function lockCasScreen(ownerDocument = document) {
  if (ownerDocument.querySelector(".cas-lock-screen")) return;
  const preferences = readPreferences();
  const overlay = ownerDocument.createElement("section");
  overlay.className = "cas-lock-screen";
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-modal", "true");
  overlay.setAttribute("aria-label", "CAS screen lock");
  const content = ownerDocument.createElement("div");
  content.className = "cas-lock-screen__content";
  const icon = ownerDocument.createElement("div");
  icon.className = "cas-lock-screen__avatar";
  icon.textContent = preferences.profileIcon;
  const title = ownerDocument.createElement("h1");
  title.textContent = preferences.displayName;
  const note = ownerDocument.createElement("p");
  note.textContent = "CAS is ready when you are.";
  const unlock = ownerDocument.createElement("button");
  unlock.className = "cas-btn cas-btn--filled";
  unlock.type = "button";
  unlock.textContent = "Continue to CAS";
  unlock.addEventListener("click", () => overlay.remove());
  content.append(icon, title, note, unlock);
  overlay.append(content);
  ownerDocument.body.append(overlay);
  unlock.focus();
}

export async function openSettingsApp(root, { onStore } = {}) {
  root.innerHTML = `
    <div class="cas-settings-app">
      <aside class="cas-settings-sidebar">
        <div class="cas-settings-brand">
          <img src="./icons/CAS-96.png" alt="">
          <div><strong>Settings</strong></div>
        </div>
        <label class="cas-settings-search">
          <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.8" cy="10.8" r="6.8"/><path d="m16 16 4 4"/></svg>
          <input id="cas-settings-search" type="search" placeholder="Search settings" aria-label="Search settings">
        </label>
        <nav class="cas-settings-nav" aria-label="Settings categories">
          ${[...new Set(SECTIONS.map((section) => section.group))].map((group) => `
            <div class="cas-settings-nav__group">
              ${SECTIONS.filter((section) => section.group === group).map((section) => `
                <button type="button" class="cas-settings-nav__item" data-section="${section.id}" aria-current="false">
                  <span class="cas-settings-nav__icon" aria-hidden="true">${section.icon}</span>
                  <span>${section.label}</span>
                </button>
              `).join("")}
            </div>
          `).join("")}
        </nav>
        <div class="cas-settings-sidebar__footer">Preferences are saved on this device</div>
      </aside>
      <main class="cas-settings-main">
        <div class="cas-settings-content" id="cas-settings-content" role="region" aria-live="polite"></div>
      </main>
    </div>
  `;

  const content = root.querySelector("#cas-settings-content");
  const navButtons = [...root.querySelectorAll(".cas-settings-nav__item")];
  const search = root.querySelector("#cas-settings-search");
  let sectionGeneration = 0;
  let stopDownloadsUpdates = () => {};

  async function activateSection(sectionId) {
    stopDownloadsUpdates();
    stopDownloadsUpdates = () => {};
    const section = SECTIONS.find((item) => item.id === sectionId);
    if (!section) return;
    const generation = ++sectionGeneration;
    const isCurrentSection = () => generation === sectionGeneration;
    search.value = "";
    navButtons.forEach((button) => {
      const active = button.dataset.section === sectionId;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-current", String(active));
      button.hidden = false;
    });
    try {
      if (sectionId === "apps") await renderAppsSection(content, onStore, isCurrentSection);
      else if (sectionId === "downloads") {
        stopDownloadsUpdates = await renderDownloadsSection(content, isCurrentSection);
      }
      else if (sectionId === "permissions") await renderPermissionsSection(content, isCurrentSection);
      else if (sectionId === "accounts") renderAccountsSection(content);
      else if (sectionId === "personalization") renderPersonalizationSection(content);
      else if (sectionId === "privacy") await renderPrivacySection(content, isCurrentSection);
      else if (sectionId === "about") await renderAboutSection(content, isCurrentSection);
      if (!isCurrentSection()) return;
      animateSettingsPage(content);
    } catch (error) {
      if (!isCurrentSection()) return;
      console.error(`[CAS] couldn't load ${section.label} settings:`, error);
      content.innerHTML = `<section class="cas-settings-page"><h2>${escapeHtml(section.label)}</h2><p class="cas-settings-error">Couldn't load this section: ${escapeHtml(error.message)}</p></section>`;
    }
  }

  navButtons.forEach((button) => {
    button.addEventListener("click", () => activateSection(button.dataset.section));
  });
  root.ownerDocument.addEventListener("keydown", (event) => {
    if (event.key === "/" && !["INPUT", "TEXTAREA", "SELECT"].includes(event.target.tagName)) {
      event.preventDefault();
      search.focus();
    }
  });
  search.addEventListener("input", () => {
    const query = search.value.trim().toLowerCase();
    sectionGeneration += 1;
    if (!query) {
      const active = navButtons.find((button) => button.classList.contains("is-active"));
      activateSection(active?.dataset.section ?? "apps");
      return;
    }
    navButtons.forEach((button) => { button.hidden = false; });
    renderSearchResults(content, query, activateSection);
  });
  search.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      search.value = "";
      const active = navButtons.find((button) => button.classList.contains("is-active"));
      activateSection(active?.dataset.section ?? "apps");
    }
  });
  await activateSection("apps");
}

function animateSettingsPage(root) {
  const page = root.querySelector(".cas-settings-page");
  if (!page) return;
  page.classList.remove("cas-settings-page--enter");
  requestAnimationFrame(() => page.classList.add("cas-settings-page--enter"));
}

function renderSearchResults(root, query, activateSection) {
  const matches = SECTIONS.filter((section) =>
    `${section.label} ${section.summary} ${section.keywords}`.toLowerCase().includes(query)
  );
  root.innerHTML = `
    <section class="cas-settings-page">
      <h2>Settings for “${escapeHtml(query)}”</h2>
      ${matches.length ? `<div class="cas-settings-cards">${matches.map((section) => `
        <button class="cas-settings-result" type="button" data-result="${section.id}">
          <span class="cas-settings-nav__icon" aria-hidden="true">${section.icon}</span>
          <strong>${section.label}</strong><span aria-hidden="true">›</span>
        </button>
      `).join("")}</div>` : `<p class="cas-settings-note">No matching settings.</p>`}
    </section>
  `;
  root.querySelectorAll("[data-result]").forEach((button) => {
    button.addEventListener("click", () => activateSection(button.dataset.result));
  });
}

async function renderAppsSection(root, onStore, isCurrentSection = () => true) {
  const raw = await fs.readText(["CAS", "apps", "index.json"]);
  if (!isCurrentSection()) return;
  const apps = raw ? JSON.parse(raw).filter((entry) => entry.type !== "plugin") : [];
  root.innerHTML = `
    <section class="cas-settings-page">
      <h2>Apps</h2>
      <article class="cas-settings-card">
        <div class="cas-settings-card__heading">
          <div><h3>Installed apps</h3></div>
          <button class="cas-btn cas-btn--tonal" id="cas-check-updates" type="button">Check for updates</button>
        </div>
        <div class="cas-settings-app-list" id="cas-settings-app-list"></div>
        <div id="cas-update-results" aria-live="polite"></div>
      </article>
    </section>
  `;
  const list = root.querySelector("#cas-settings-app-list");
  if (!apps.length) {
    list.innerHTML = `<p class="cas-settings-note">No installed apps.</p>
      <button class="cas-btn cas-btn--tonal" id="cas-settings-open-store" type="button">Open Store</button>`;
    root.querySelector("#cas-settings-open-store")?.addEventListener("click", () => onStore?.());
  } else {
    apps.forEach((app) => {
      const row = root.ownerDocument.createElement("div");
      row.className = "cas-settings-app-row";
      const details = root.ownerDocument.createElement("div");
      details.innerHTML = `<strong>${escapeHtml(app.name)}</strong>`;
      const uninstall = root.ownerDocument.createElement("button");
      uninstall.type = "button";
      uninstall.className = "cas-btn cas-btn--danger";
      uninstall.textContent = "Uninstall";
      uninstall.addEventListener("click", async () => {
        if (!confirm(`Uninstall ${app.name}? This deletes its files and can't be undone.`)) return;
        uninstall.disabled = true;
        try {
          await uninstallApp(app.appId ?? app.name);
          announceAppRegistryChange();
          await renderAppsSection(root, onStore, isCurrentSection);
        } catch (error) {
          alert(`Couldn't uninstall "${app.name}": ${error.message}`);
          uninstall.disabled = false;
        }
      });
      row.append(details, uninstall);
      list.append(row);
    });
  }
  root.querySelector("#cas-check-updates").addEventListener("click", () => runUpdateCheck(root));
}

async function renderDownloadsSection(root, isCurrentSection = () => true) {
  root.innerHTML = `
    <section class="cas-settings-page">
      <h2>Jobs</h2>
      <p class="cas-settings-note">Track downloads, installs, app launches, legacy archive extraction, background services, and plugin-scheduled tasks.</p>
      <article class="cas-settings-card">
        <div class="cas-settings-card__heading"><div><h3>Running jobs</h3></div></div>
        <div class="cas-download-list" aria-live="polite"></div>
      </article>
      <article class="cas-settings-card">
        <details class="cas-job-history">
          <summary>Job history</summary>
          <div class="cas-job-history__list" aria-live="polite"></div>
        </details>
      </article>
      <article class="cas-settings-card">
        <div class="cas-settings-card__heading"><div><h3>App storage</h3></div></div>
        <div class="cas-storage-usage"></div>
      </article>
      <article class="cas-settings-card">
        <div class="cas-settings-card__heading"><div><h3>Automatic cleanup history</h3></div></div>
        <div class="cas-storage-cleanup-list"></div>
      </article>
    </section>
  `;
  const jobsContainer = root.querySelector(".cas-download-list");
  const historyContainer = root.querySelector(".cas-job-history__list");
  const usageContainer = root.querySelector(".cas-storage-usage");
  const cleanupContainer = root.querySelector(".cas-storage-cleanup-list");
  let downloads = [];

  async function stopJob(job) {
    if (job.category === "background") {
      if (job.pluginId) stopPluginWorker(job.pluginId);
      else if (job.appId) stopAppWorker(job.appId);
      else stopCasJob(job.id, job.ownerId, "Stopped in Settings.");
    } else if (job.category === "scheduled") {
      stopScheduledPluginJob(job.id);
    } else if (job.category === "plugin") {
      await requestPluginJobStop(job.ownerId.slice("plugin:".length), job.id);
      stopCasJob(job.id, job.ownerId, "Stopped in Settings.");
    } else {
      stopCasJob(job.id, job.ownerId, "Stopped in Settings.");
    }
  }

  function renderJobs(jobs = listInstallJobs()) {
    const visibleJobs = [...jobs];
    for (const download of downloads) {
      if (!visibleJobs.some((job) => job.id === download.jobId)) {
        visibleJobs.push({
          id: download.jobId,
          name: download.name,
          phase: download.state === "downloading"
            ? "Downloading"
            : download.state === "paused"
              ? "Paused"
              : "Download ready",
          status: download.state === "downloading"
            ? "running"
            : download.state === "paused"
              ? "paused"
              : "complete",
          progress: download.state === "complete" ? 100 : null,
          detail: download.error || "",
          updatedAt: download.updatedAt,
        });
      }
    }
    const downloadsById = new Map(downloads.map((download) => [download.jobId, download]));
    const activeRows = [];
    const historyRows = [];
    visibleJobs.forEach((job) => {
      const download = downloadsById.get(job.id);
      const state = download?.pauseReason === "user" ? "paused" : download?.state;
      const paused = state === "paused" || job.status === "paused";
      const status = paused ? "paused" : job.status;
      const isActive = status === "running" || status === "scheduled" || status === "paused";
      const stateName = job.status === "cancelled" ? "cancelled" : status || "stopped";
      const row = root.ownerDocument.createElement("article");
      row.className = `cas-download-job cas-download-job--${stateName}`;
      row.dataset.jobId = job.id;
      const heading = root.ownerDocument.createElement("div");
      heading.className = "cas-download-job__heading";
      const indicator = root.ownerDocument.createElement("span");
      indicator.className = `cas-job-indicator cas-job-indicator--${stateName}`;
      indicator.setAttribute("role", "img");
      indicator.setAttribute("aria-label", status === "running" ? "Running" : status === "failed" ? "Failed" : status === "complete" ? "Succeeded" : "Stopped");
      const name = root.ownerDocument.createElement("strong");
      name.textContent = job.name;
      const phase = root.ownerDocument.createElement("span");
      const downloading = state === "downloading" && !paused;
      phase.textContent = paused
        ? "Paused"
        : downloading
          ? job.phase || "Downloading"
          : state === "complete" && job.status !== "running"
            ? "Downloaded"
            : job.phase;
      heading.append(indicator, name, phase);
      row.append(heading);
      if (downloading || paused || state === "complete" || job.status === "running") {
        const progress = root.ownerDocument.createElement("progress");
        progress.max = 100;
        const cachedProgress = download?.totalBytes
          ? Math.floor(download.completedBytes / download.totalBytes * 100)
          : null;
        if (Number.isFinite(job.progress)) progress.value = job.progress;
        else if (cachedProgress !== null) progress.value = cachedProgress;
        if (state === "complete") progress.value = 100;
        row.append(progress);
      }
      const detailText = paused ? download?.error || job.detail : job.detail;
      if (detailText) {
        const detail = root.ownerDocument.createElement("p");
        detail.textContent = detailText;
        row.append(detail);
      }
      const timestamp = root.ownerDocument.createElement("small");
      timestamp.textContent = new Date(job.updatedAt || download?.updatedAt || Date.now()).toLocaleString();
      row.append(timestamp);

      const installing = state === "complete" && job.status === "running" &&
        job.phase !== "Download complete" && job.phase !== "Download ready";
      if (download && (downloading || paused || (state === "complete" && !installing))) {
        const actions = root.ownerDocument.createElement("div");
        actions.className = "cas-download-job__actions";
        const error = root.ownerDocument.createElement("p");
        error.className = "cas-download-job__error";
        error.hidden = true;
        const addAction = (label, action) => {
          const button = root.ownerDocument.createElement("button");
          button.className = "cas-btn cas-btn--text";
          button.type = "button";
          button.textContent = label;
          button.addEventListener("click", async () => {
            if (action === "delete" && !confirm(`Stop and delete the download for ${job.name}? This removes its saved chunks.`)) return;
            actions.querySelectorAll("button").forEach((control) => { control.disabled = true; });
            error.hidden = true;
            try {
              if (action === "pause") await pauseBackgroundDownload(job.id);
              else if (action === "resume") await resumeBackgroundDownload(job.id);
              else await deleteBackgroundDownload(job.id);
              await refreshDownloads();
            } catch (actionError) {
              const currentRow = [...jobsContainer.querySelectorAll(".cas-download-job")]
                .find((item) => item.dataset.jobId === job.id);
              const currentError = currentRow?.querySelector(".cas-download-job__error");
              if (currentError) {
                currentError.textContent = `Couldn't ${action} this download: ${actionError.message}`;
                currentError.hidden = false;
              }
              currentRow?.querySelectorAll(".cas-download-job__actions button")
                .forEach((control) => { control.disabled = false; });
            }
          });
          actions.append(button);
        };
        if (downloading) addAction("Pause", "pause");
        if (paused) addAction("Resume", "resume");
        if (!installing) addAction("Delete download", "delete");
        row.append(actions, error);
      } else if (job.category && job.category !== "install" && job.category !== "download" && job.category !== "launch") {
        const actions = root.ownerDocument.createElement("div");
        actions.className = "cas-download-job__actions";
        const addButton = (label, action) => {
          const button = root.ownerDocument.createElement("button");
          button.className = "cas-btn cas-btn--text";
          button.type = "button";
          button.textContent = label;
          button.addEventListener("click", async () => {
            button.disabled = true;
            try {
              if (action === "stop") {
                await stopJob(job);
              } else {
                if (isActive) await stopJob(job);
                removeInstallJob(job.id);
              }
            } catch (error) {
              alert(`Couldn't ${action} "${job.name}": ${error.message}`);
              button.disabled = false;
            }
          });
          actions.append(button);
        };
        if (isActive && (job.category !== "plugin" || job.canStop)) addButton("Stop", "stop");
        if (!isActive || job.category !== "plugin" || job.canStop) addButton("Delete job", "delete");
        row.append(actions);
      } else if (!download && !isActive) {
        const actions = root.ownerDocument.createElement("div");
        actions.className = "cas-download-job__actions";
        const remove = root.ownerDocument.createElement("button");
        remove.className = "cas-btn cas-btn--text";
        remove.type = "button";
        remove.textContent = "Delete history";
        remove.addEventListener("click", () => removeInstallJob(job.id));
        actions.append(remove);
        row.append(actions);
      }
      (isActive ? activeRows : historyRows).push(row);
    });
    jobsContainer.replaceChildren(...activeRows);
    if (!activeRows.length) jobsContainer.textContent = "No jobs are currently running.";
    historyContainer.replaceChildren(...historyRows);
    if (!historyRows.length) historyContainer.textContent = "Completed, failed, and stopped jobs will appear here.";
  }

  async function refreshDownloads() {
    try {
      downloads = await listManagedDownloads();
      if (isCurrentSection()) renderJobs();
    } catch (error) {
      console.error("[CAS] couldn't load background downloads:", error);
      jobsContainer.textContent = `Couldn't load downloads: ${error.message}`;
    }
  }

  async function renderStorageDetails() {
    const raw = await fs.readText(["CAS", "apps", "index.json"]);
    const apps = raw ? JSON.parse(raw) : [];
    const usage = await Promise.all(apps
      .filter((app) => app.appId && /^[a-z0-9-]+$/.test(app.appId))
      .map(async (app) => {
        const dir = await fs.getDir(["CAS", "apps", "storage", app.appId]);
        return { name: app.name, size: await measureDirectory(dir) };
      }));
    if (!isCurrentSection()) return;
    usageContainer.replaceChildren();
    if (!usage.length) {
      usageContainer.textContent = "No app storage is in use.";
    } else {
      usage.forEach((entry) => {
        const item = root.ownerDocument.createElement("p");
        item.className = "cas-settings-note";
        item.textContent = `${entry.name}: ${formatStorageBytes(entry.size)}`;
        usageContainer.append(item);
      });
    }

    const cleanupRaw = await fs.readText(["CAS", "apps", "storage-cleanup.json"]);
    const events = cleanupRaw ? JSON.parse(cleanupRaw) : [];
    cleanupContainer.replaceChildren();
    if (!events.length) {
      cleanupContainer.textContent = "No files have been removed.";
      return;
    }
    events.forEach((event) => {
      const item = root.ownerDocument.createElement("article");
      item.className = "cas-storage-cleanup";
      const title = root.ownerDocument.createElement("strong");
      title.textContent = `${event.appName} — ${new Date(event.removedAt).toLocaleString()}`;
      const files = root.ownerDocument.createElement("p");
      files.textContent = (event.deleted ?? [])
        .map((file) => `${file.path} (${formatStorageBytes(file.size)})`)
        .join(", ");
      item.append(title, files);
      cleanupContainer.append(item);
    });
  }

  renderJobs();
  await refreshDownloads();
  await renderStorageDetails();
  if (!isCurrentSection()) return () => {};
  let refreshTimer;
  const unsubscribe = subscribeToInstallJobs((jobs) => {
    renderJobs(jobs);
    root.ownerDocument.defaultView.clearTimeout(refreshTimer);
    refreshTimer = root.ownerDocument.defaultView.setTimeout(() => {
      refreshDownloads().catch((error) => console.error("[CAS] download refresh failed:", error));
    }, 250);
  });
  const storageChannel = typeof BroadcastChannel === "function"
    ? new BroadcastChannel("cas-storage-events")
    : null;
  storageChannel?.addEventListener("message", () => {
    renderStorageDetails().catch((error) => {
      console.error("[CAS] couldn't refresh storage details:", error);
    });
  });
  return () => {
    unsubscribe();
    root.ownerDocument.defaultView.clearTimeout(refreshTimer);
    storageChannel?.close();
  };
}

async function measureDirectory(dir) {
  let total = 0;
  for await (const [, handle] of dir.entries()) {
    if (handle.kind === "directory") total += await measureDirectory(handle);
    else total += (await handle.getFile()).size;
  }
  return total;
}

function formatStorageBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = "B";
  for (const next of units) {
    value /= 1024;
    unit = next;
    if (value < 1024) break;
  }
  return `${value.toFixed(1)} ${unit}`;
}

function renderAccountsSection(root) {
  const preferences = readPreferences();
  root.innerHTML = `
    <section class="cas-settings-page">
      <h2>Accounts</h2>
      <article class="cas-settings-card">
        <div class="cas-settings-card__heading"><div><h3>This device</h3></div><span class="cas-account-avatar">${escapeHtml(preferences.profileIcon)}</span></div>
        <form id="cas-profile-form" class="cas-profile-form">
          <label>Profile name<input id="cas-profile-name" maxlength="40" value="${escapeHtml(preferences.displayName)}" autocomplete="nickname"></label>
          <label>Profile mark<select id="cas-profile-icon">${PROFILE_MARKS.map((mark) => `<option value="${mark}" ${preferences.profileIcon === mark ? "selected" : ""}>${mark}</option>`).join("")}</select></label>
          <button class="cas-btn cas-btn--tonal" type="submit">Save profile</button>
          <p class="cas-settings-status" id="cas-profile-status" role="status"></p>
        </form>
      </article>
      <article class="cas-settings-card">
        <div class="cas-settings-card__heading"><div><h3>JXO account</h3></div><span class="cas-account-cloud" aria-hidden="true">↗</span></div>
        <p class="cas-settings-note">Backups include app names and sanitized links only.</p>
        <div class="cas-account-actions">
          <button class="cas-btn cas-btn--tonal" id="cas-jxo-connect" type="button">Connect or sign in</button>
          <button class="cas-btn cas-btn--filled" id="cas-jxo-backup" type="button">Back up app list</button>
          <button class="cas-btn cas-btn--text" id="cas-jxo-manage" type="button">Manage JXO account ↗</button>
        </div>
        <p class="cas-settings-status" id="cas-jxo-status" role="status">Not connected in this session.</p>
      </article>
    </section>
  `;

  root.querySelector("#cas-profile-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const status = root.querySelector("#cas-profile-status");
    const profileIcon = root.querySelector("#cas-profile-icon").value;
    savePreferences({
      ...readPreferences(),
      displayName: root.querySelector("#cas-profile-name").value.trim() || DEFAULT_PREFERENCES.displayName,
      profileIcon,
    }, status, "Profile saved on this browser.");
    root.querySelector(".cas-account-avatar").textContent = profileIcon;
  });

  const connectButton = root.querySelector("#cas-jxo-connect");
  const backupButton = root.querySelector("#cas-jxo-backup");
  const status = root.querySelector("#cas-jxo-status");
  connectButton.addEventListener("click", async () => {
    await connectJxo(status, connectButton, backupButton);
  });
  backupButton.addEventListener("click", async () => {
    backupButton.disabled = true;
    status.textContent = "Preparing your app list…";
    try {
      const sdk = await getJxoClient();
      if (!sdk.isAuthenticated()) {
        status.textContent = "Please sign in to JXO to continue.";
        sdk.login(location.href);
        return;
      }
      const raw = await fs.readText(["CAS", "apps", "index.json"]);
      const apps = raw ? JSON.parse(raw) : [];
      const data = await sdk.getAppData();
      const current = data && typeof data === "object" && !Array.isArray(data) ? data : {};
      const existingCas = current.cas && typeof current.cas === "object" && !Array.isArray(current.cas)
        ? current.cas
        : {};
      const installedApps = Object.fromEntries(apps.map((app, index) => {
        const downloadUrls = Object.fromEntries(
          [app.downloadUrl, app.hpk, app.url, app.updateUrl]
            .filter((value) => typeof value === "string")
            .map(sanitizeBackupUrl)
            .filter(Boolean)
            .map((url, urlIndex) => [`url_${urlIndex}`, url])
        );
        return [`app_${index}`, {
          id: app.appId ?? app.name,
          name: app.name,
          type: app.type,
          downloadUrls,
        }];
      }));
      await sdk.updateAppData({
        ...current,
        cas: {
          ...existingCas,
          installedApps,
          backedUpAt: new Date().toISOString(),
        },
      });
      status.textContent = `Backed up ${apps.length} app${apps.length === 1 ? "" : "s"} to your JXO account.`;
    } catch (error) {
      console.error("[CAS] JXO app backup failed:", error);
      status.textContent = `Backup failed: ${error.message}`;
    } finally {
      backupButton.disabled = false;
    }
  });
  root.querySelector("#cas-jxo-manage").addEventListener("click", async () => {
    try {
      const sdk = await loadJxoSdk();
      sdk.openAccountManager();
    } catch (error) {
      status.textContent = `Couldn't open JXO account settings: ${error.message}`;
    }
  });
}

function renderPersonalizationSection(root) {
  const preferences = readPreferences();
  root.innerHTML = `
    <section class="cas-settings-page">
      <h2>Personalization</h2>
      <article class="cas-settings-card">
        <div class="cas-settings-card__heading"><div><h3>Appearance</h3></div></div>
        <div class="cas-settings-controls">
          <label>Color theme<select id="cas-theme-select">
            <option value="dark" ${preferences.theme === "dark" ? "selected" : ""}>Dark</option>
            <option value="light" ${preferences.theme === "light" ? "selected" : ""}>Light</option>
            <option value="system" ${preferences.theme === "system" ? "selected" : ""}>Use device setting</option>
          </select></label>
          <label>Accent color<select id="cas-accent-select">${Object.entries(ACCENTS).map(([name, value]) => `<option value="${name}" ${preferences.accent === name ? "selected" : ""}>${name[0].toUpperCase()}${name.slice(1)}</option>`).join("")}</select></label>
        </div>
        <div class="cas-settings-wallpapers" role="group" aria-label="Wallpaper">
          ${Object.keys(WALLPAPERS).map((name) => `<button type="button" class="cas-wallpaper-choice ${preferences.wallpaper === name ? "is-selected" : ""}" data-wallpaper="${name}" aria-pressed="${preferences.wallpaper === name}"><span class="cas-wallpaper-choice__preview cas-wallpaper-choice__preview--${name}"></span><span>${name[0].toUpperCase()}${name.slice(1)}</span></button>`).join("")}
        </div>
        <label class="cas-settings-file">Use your own wallpaper<input id="cas-wallpaper-file" type="file" accept="image/png,image/jpeg,image/webp"></label>
        <p class="cas-settings-status" id="cas-personalization-status" role="status"></p>
      </article>
      <article class="cas-settings-card">
        <div class="cas-settings-card__heading"><div><h3>Cursor</h3></div></div>
        <label class="cas-settings-inline">Cursor style<select id="cas-cursor-select">
          ${["default", "pointer", "crosshair", "grab", "cell", "help"].map((cursor) => `<option value="${cursor}" ${preferences.cursor === cursor ? "selected" : ""}>${cursor[0].toUpperCase()}${cursor.slice(1)}</option>`).join("")}
        </select></label>
      </article>
    </section>
  `;
  const status = root.querySelector("#cas-personalization-status");
  const updatePreference = (key, value, message) => {
    savePreferences({ ...readPreferences(), [key]: value }, status, message);
  };
  root.querySelector("#cas-theme-select").addEventListener("change", (event) => updatePreference("theme", event.target.value, "Theme updated."));
  root.querySelector("#cas-accent-select").addEventListener("change", (event) => updatePreference("accent", event.target.value, "Accent color updated."));
  root.querySelector("#cas-cursor-select").addEventListener("change", (event) => updatePreference("cursor", event.target.value, "Cursor style updated."));
  root.querySelectorAll("[data-wallpaper]").forEach((button) => {
    button.addEventListener("click", () => {
      root.querySelectorAll("[data-wallpaper]").forEach((choice) => {
        const selected = choice === button;
        choice.classList.toggle("is-selected", selected);
        choice.setAttribute("aria-pressed", String(selected));
      });
      updatePreference("wallpaper", button.dataset.wallpaper, "Wallpaper updated.");
    });
  });
  root.querySelector("#cas-wallpaper-file").addEventListener("change", async (event) => {
    const [file] = event.target.files ?? [];
    if (!file) return;
    if (!["image/png", "image/jpeg", "image/webp"].includes(file.type) || file.size > 1_500_000) {
      status.textContent = "Choose a PNG, JPEG or WebP image smaller than 1.5 MB.";
      event.target.value = "";
      return;
    }
    try {
      const customWallpaper = await readFileAsDataUrl(file);
      savePreferences({ ...readPreferences(), wallpaper: "custom", customWallpaper }, status, "Custom wallpaper saved.");
    } catch (error) {
      status.textContent = `Couldn't read that image: ${error.message}`;
    }
  });
}

async function renderPermissionsSection(root, isCurrentSection = () => true) {
  const subjects = await listPermissionSubjects();
  if (!isCurrentSection()) return;
  root.innerHTML = `
    <section class="cas-settings-page">
      <h2>Permissions</h2>
      <p class="cas-settings-note">Expand an app or plugin to review and change its access. Changes take effect immediately.</p>
      <div class="cas-permissions-list" id="cas-permissions-list"></div>
    </section>
  `;
  const list = root.querySelector("#cas-permissions-list");
  if (!subjects.length) {
    list.innerHTML = `<p class="cas-settings-note">No apps or plugins have requested permissions.</p>`;
    return;
  }
  subjects.forEach((subject) => {
    const card = root.ownerDocument.createElement("details");
    card.className = "cas-permission-subject";
    const summary = root.ownerDocument.createElement("summary");
    summary.className = "cas-permission-subject__summary";
    const heading = root.ownerDocument.createElement("strong");
    heading.textContent = subject.name;
    const kind = root.ownerDocument.createElement("small");
    kind.textContent = subject.kind === "plugin" ? "Plugin" : "App";
    summary.append(heading, kind);
    card.append(summary);
    Object.values(PERMISSIONS)
      .filter((permission) =>
        !(subject.kind === "plugin" && permission === PERMISSIONS.APP_STORAGE)
      )
      .forEach((permission) => {
        const label = root.ownerDocument.createElement("label");
        label.className = "cas-perm-row";
        const checkbox = root.ownerDocument.createElement("input");
        checkbox.type = "checkbox";
        checkbox.checked = subject.permissions.has(permission);
        const copy = root.ownerDocument.createElement("span");
        copy.innerHTML = `<strong>${escapeHtml(PERMISSION_COPY[permission].label)}</strong><small>${escapeHtml(PERMISSION_COPY[permission].desc)}</small>`;
        checkbox.addEventListener("change", async () => {
          checkbox.disabled = true;
          try {
            if (checkbox.checked) await grantPermission(subject.appId, permission);
            else await revokePermission(subject.appId, permission);
            if (permission === PERMISSIONS.BACKGROUND_WORKERS && !subject.appId.startsWith("plugin:")) {
              await syncAppWorkerState(subject.appId);
            }
          } catch (error) {
            alert(`Couldn't update permission: ${error.message}`);
            checkbox.checked = !checkbox.checked;
          } finally {
            checkbox.disabled = false;
          }
        });
        label.append(checkbox, copy);
        card.append(label);
      });

    if (subject.kind === "app") {
      const quota = root.ownerDocument.createElement("p");
      quota.className = "cas-settings-note";
      quota.textContent = `App storage allocation: ${formatStorageBytes(subject.storageQuotaBytes || 5_000_000_000)}. Apps can request a higher limit when needed.`;
      card.append(quota);
    }

    if (subject.userSpaceAccess.length) {
      const access = root.ownerDocument.createElement("div");
      access.className = "cas-permission-subject__scopes";
      const accessHeading = root.ownerDocument.createElement("strong");
      accessHeading.textContent = "Approved userspace folders";
      const folders = root.ownerDocument.createElement("p");
      folders.textContent = subject.userSpaceAccess
        .map((folder) => `casf/CAS/userspace${folder ? `/${folder}` : ""}`)
        .join(", ");
      const revokeFolders = root.ownerDocument.createElement("button");
      revokeFolders.type = "button";
      revokeFolders.className = "cas-btn cas-btn--danger";
      revokeFolders.textContent = "Revoke folder access";
      revokeFolders.addEventListener("click", async () => {
        revokeFolders.disabled = true;
        try {
          await revokePermission(subject.appId, PERMISSIONS.USERSPACE_WRITE);
          await renderPermissionsSection(root, isCurrentSection);
        } catch (error) {
          alert(`Couldn't revoke folder access: ${error.message}`);
          revokeFolders.disabled = false;
        }
      });
      access.append(accessHeading, folders, revokeFolders);
      card.append(access);
    }
    list.append(card);
  });
}

async function renderPrivacySection(root) {
  const preferences = readPreferences();
  root.innerHTML = `
    <section class="cas-settings-page">
      <h2>Privacy &amp; security</h2>
      <p class="cas-settings-note">CAS screen lock is not device security.</p>
      <article class="cas-settings-card">
        <div class="cas-settings-card__heading"><div><h3>CAS screen lock</h3></div></div>
        <label class="cas-settings-switch"><span>Show lock screen on launch</span><input id="cas-lock-on-launch" type="checkbox" ${preferences.lockOnLaunch ? "checked" : ""}><span class="cas-switch-track" aria-hidden="true"></span></label>
        <button class="cas-btn cas-btn--tonal" id="cas-lock-now" type="button">Lock CAS now</button>
        <p class="cas-settings-note">Anyone can continue past this screen. Use your device lock for security.</p>
        <p class="cas-settings-status" id="cas-lock-status" role="status"></p>
      </article>
    </section>
  `;
  root.querySelector("#cas-lock-on-launch").addEventListener("change", (event) => {
    savePreferences({ ...readPreferences(), lockOnLaunch: event.target.checked }, root.querySelector("#cas-lock-status"), "Lock screen preference saved.");
  });
  root.querySelector("#cas-lock-now").addEventListener("click", () => lockCasScreen(root.ownerDocument));
}

async function renderAboutSection(root, isCurrentSection = () => true) {
  root.innerHTML = `
    <section class="cas-settings-page">
      <h2>About CAS</h2>
      <p class="cas-settings-note">Version details and recent changes.</p>
      <article class="cas-settings-card cas-about-card">
        <img src="./icons/CAS-96.png" alt="" width="56" height="56">
        <div><h3>Cora App Services</h3><p>Apps, storage, and background tasks in one place.</p></div>
      </article>
      <article class="cas-settings-card">
        <div class="cas-settings-card__heading"><div><h3>Versions</h3></div></div>
        <dl class="cas-about-versions">
          <div><dt>CAS shell</dt><dd>v${CAS_SHELL_VERSION}</dd></div>
          <div><dt>Service worker</dt><dd id="cas-about-sw-version">Checking…</dd></div>
        </dl>
        <p class="cas-settings-note" id="cas-about-sw-detail" aria-live="polite"></p>
      </article>
      <article class="cas-settings-card">
        <div class="cas-settings-card__heading"><div><h3>Changelog</h3></div></div>
        <div class="cas-about-changelog">
          ${CAS_CHANGELOG.map(({ version, changes }) => `
            <section>
              <h4>CAS v${escapeHtml(version)}</h4>
              <ul>${changes.map((change) => `<li>${escapeHtml(change)}</li>`).join("")}</ul>
            </section>
          `).join("")}
        </div>
      </article>
    </section>
  `;
  const version = root.querySelector("#cas-about-sw-version");
  const detail = root.querySelector("#cas-about-sw-detail");
  if (!("serviceWorker" in navigator)) {
    version.textContent = "Not supported";
    detail.textContent = "This browser does not support service workers.";
    return;
  }
  try {
    const scope = new URL("../", import.meta.url).pathname;
    const registration = await navigator.serviceWorker.getRegistration(scope);
    if (!isCurrentSection()) return;
    const worker = navigator.serviceWorker.controller ||
      registration?.active || registration?.waiting || registration?.installing;
    if (!worker) {
      version.textContent = "Not active";
      detail.textContent = "No CAS service worker is currently registered for this shell.";
      return;
    }
    const workerUrl = new URL(worker.scriptURL);
    const workerVersion = workerUrl.searchParams.get("v");
    version.textContent = workerVersion ? `v${workerVersion}` : "Unversioned";
    detail.textContent = `Scope: ${registration?.scope ?? scope}`;
  } catch (error) {
    if (!isCurrentSection()) return;
    console.error("[CAS] could not read the active service worker version:", error);
    version.textContent = "Unavailable";
    detail.textContent = `Couldn't read the service worker version: ${error.message}`;
  }
}

function savePreferences(preferences, status, message) {
  try {
    localStorage.setItem(PREFERENCES_KEY, JSON.stringify(preferences));
    applyPreferences(status.ownerDocument);
    status.textContent = message;
  } catch (error) {
    console.error("[CAS] could not save preferences:", error);
    status.textContent = `Couldn't save this setting: ${error.message}`;
  }
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener("load", () => resolve(reader.result));
    reader.addEventListener("error", () => reject(reader.error ?? new Error("File read failed.")));
    reader.readAsDataURL(file);
  });
}

function loadJxoSdk() {
  if (window.Jxo) return Promise.resolve(window.Jxo);
  if (!jxoScriptPromise) {
    jxoScriptPromise = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = JXO_SDK_URL;
      script.async = true;
      script.crossOrigin = "anonymous";
      script.onload = () => window.Jxo
        ? resolve(window.Jxo)
        : reject(new Error("The JXO SDK loaded without its client."));
      script.onerror = () => reject(new Error("Couldn't load the JXO SDK."));
      document.head.append(script);
    }).catch((error) => {
      jxoScriptPromise = undefined;
      throw error;
    });
  }
  return jxoScriptPromise;
}

async function getJxoClient() {
  const response = await fetch(JXO_TRUSTED_SITES_URL, { mode: "cors", cache: "no-store" });
  if (!response.ok) throw new Error(`Couldn't check JXO's trusted sites (${response.status}).`);
  const trustedSites = (await response.json()).trustedSites;
  const hostname = location.hostname.toLowerCase();
  const isTrusted = Array.isArray(trustedSites) && trustedSites.some((site) => {
    const trustedHost = String(site).toLowerCase();
    return hostname === trustedHost || hostname.endsWith(`.${trustedHost}`);
  });
  if (!isTrusted) {
    throw new Error(`JXO does not trust ${hostname} yet. The JXO site owner must add this host to its trusted sites before sign-in can work.`);
  }
  const sdk = await loadJxoSdk();
  await sdk.init("cas");
  return sdk;
}

async function connectJxo(status, connectButton, backupButton) {
  connectButton.disabled = true;
  status.textContent = "Connecting to JXO…";
  try {
    const sdk = await getJxoClient();
    if (!sdk.isAuthenticated()) {
      status.textContent = "Opening JXO sign-in…";
      sdk.login(location.href);
      return;
    }
    const user = sdk.getUser();
    const identity = user?.name || user?.username || user?.email || "your JXO account";
    status.textContent = `Connected as ${identity}.`;
    backupButton.disabled = false;
  } catch (error) {
    console.error("[CAS] JXO sign-in failed:", error);
    status.textContent = `Couldn't connect to JXO: ${error.message}`;
  } finally {
    connectButton.disabled = false;
  }
}

function sanitizeBackupUrl(value) {
  try {
    const url = new URL(value, location.href);
    if (url.protocol !== "https:" && url.origin !== location.origin) return "";
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.href;
  } catch {
    console.warn("[CAS] skipped an invalid app URL in the JXO backup.");
    return "";
  }
}

async function runUpdateCheck(root) {
  const button = root.querySelector("#cas-check-updates");
  const results = root.querySelector("#cas-update-results");
  if (!button || !results) return;
  button.disabled = true;
  results.innerHTML = `<p class="cas-settings-note">Checking for signed updates…</p>`;
  try {
    const updates = await checkAllForUpdates();
    if (!updates.length) {
      results.innerHTML = `<p class="cas-settings-note">Everything is up to date.</p>`;
      return;
    }
    results.innerHTML = "";
    updates.forEach((update) => results.appendChild(renderUpdateRow(update, root.ownerDocument)));
  } catch (error) {
    results.innerHTML = `<p class="cas-settings-error">Update check failed: ${escapeHtml(error.message)}</p>`;
  } finally {
    button.disabled = false;
  }
}

function renderUpdateRow(update, ownerDocument) {
  const row = ownerDocument.createElement("div");
  row.className = "cas-settings-update-row";
  row.innerHTML = `
    <div><strong>${escapeHtml(update.app.name)}</strong></div>
    <button class="cas-btn cas-btn--tonal" type="button">Update</button>
  `;
  row.querySelector("button").addEventListener("click", async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    button.textContent = "Verifying…";
    try {
      await applyUpdate(update);
      announceAppRegistryChange();
      button.textContent = "Updated";
    } catch (error) {
      alert(`Update failed: ${error.message}`);
      button.disabled = false;
      button.textContent = "Update";
    }
  });
  return row;
}
