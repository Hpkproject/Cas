/**
 * permissions.js
 * -----------------------------------------------------------------------
 * Apps (and plugins) declare the CAS-level permissions they need in their
 * manifest: "notif" (send notifications via CAS.notify), "app_storage"
 * (private read/write storage), legacy "filesystem" access, and
 * "background_workers" (run a persistent worker started at CAS boot).
 * Declared permissions are shown
 * as a consent list at install time; anything an app calls at runtime
 * without having declared it triggers a one-off runtime prompt instead,
 * mirroring how browsers handle undeclared permission requests.
 * -----------------------------------------------------------------------
 */

import { fs } from "./fs-manager.js";

/** Minimal HTML-escape for anything interpolated into a dialog's innerHTML that isn't from a fixed, trusted string — app/plugin names and descriptions come from a manifest a third party wrote, so this is the one thing standing between an .hpk author and script execution inside CAS's own privileged origin. */
export function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

export const PERMISSIONS = {
  NOTIF: "notif",
  FILESYSTEM: "filesystem",
  APP_STORAGE: "app_storage",
  USERSPACE_WRITE: "userspace_write",
  BACKGROUND_WORKERS: "background_workers",
};

export const PERMISSION_COPY = {
  [PERMISSIONS.NOTIF]: {
    label: "Send notifications",
    desc: "Show notifications on your behalf via CAS.",
  },
  [PERMISSIONS.FILESYSTEM]: {
    label: "Full casf access (legacy)",
    desc: "Read and write most files in the CAS storage folder. Prefer app storage or a user-selected folder.",
  },
  [PERMISSIONS.APP_STORAGE]: {
    label: "App storage",
    desc: "Read and write this app's private files, with a 5 GB default limit. The app can ask you to approve more.",
  },
  [PERMISSIONS.USERSPACE_WRITE]: {
    label: "Write to selected userspace folders",
    desc: "Write only in folders you explicitly selected in casf/CAS/userspace.",
  },
  [PERMISSIONS.BACKGROUND_WORKERS]: {
    label: "Run in the background",
    desc: "Start a background worker automatically when CAS starts.",
  },
};

/** Pulls the (possibly empty) list of valid permission ids off a manifest. */
export function declaredPermissions(manifest) {
  const raw = manifest.permissions ?? [];
  return raw.filter((p) =>
    p !== PERMISSIONS.USERSPACE_WRITE && Object.values(PERMISSIONS).includes(p)
  );
}

/**
 * Renders the M3 permission-consent list shown during install, one row
 * per declared permission with its own toggle. Resolves to the set of
 * permission ids the user actually granted (a subset of `requested`).
 */
export function showPermissionDialog({ name, icon, requested }) {
  if (requested.length === 0) return Promise.resolve(new Set());

  return new Promise((resolve) => {
    const dialog = document.createElement("dialog");
    dialog.className = "cas-dialog";
    let settled = false;
    const finish = (granted) => {
      if (settled) return;
      settled = true;
      dialog.close();
      dialog.remove();
      resolve(granted);
    };
    const rows = requested
      .map(
        (perm) => `
        <label class="cas-perm-row">
          <input type="checkbox" checked data-perm="${perm}" />
          <span>
            <strong>${PERMISSION_COPY[perm].label}</strong>
            <small>${PERMISSION_COPY[perm].desc}</small>
          </span>
        </label>`
      )
      .join("");

    dialog.innerHTML = `
      <div class="cas-dialog__body">
        <img class="cas-dialog__icon" src="${icon}" alt="" />
        <h2 class="cas-dialog__title">${escapeHtml(name)} wants permission to:</h2>
        <div class="cas-perm-list">${rows}</div>
      </div>
      <div class="cas-dialog__actions">
        <button class="cas-btn cas-btn--text" data-action="deny-all">Deny all</button>
        <button class="cas-btn cas-btn--filled" data-action="continue">Continue</button>
      </div>
    `;

    dialog.addEventListener("click", (e) => {
      const action = e.target?.dataset?.action;
      if (!action) return;
      let granted = new Set();
      if (action === "continue") {
        granted = new Set(
          [...dialog.querySelectorAll("input[data-perm]")]
            .filter((el) => el.checked)
            .map((el) => el.dataset.perm)
        );
      }
      finish(granted);
    });
    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      finish(new Set());
    });

    document.body.appendChild(dialog);
    dialog.showModal();
  });
}

/**
 * One-off runtime prompt for a permission the app never declared in its
 * manifest. Used as the fallback path when a call to CAS.notify /
 * CAS.fs.modify arrives from an app that didn't ask up front.
 */
export function showRuntimePermissionPrompt(appName, permission) {
  return new Promise((resolve) => {
    const copy = PERMISSION_COPY[permission];
    const dialog = document.createElement("dialog");
    dialog.className = "cas-dialog";
    let settled = false;
    const finish = (allowed) => {
      if (settled) return;
      settled = true;
      dialog.close();
      dialog.remove();
      resolve(allowed);
    };
    dialog.innerHTML = `
      <div class="cas-dialog__body">
        <h2 class="cas-dialog__title">${escapeHtml(appName)}</h2>
        <p class="cas-dialog__desc">wants to: <strong>${escapeHtml(copy.label)}</strong><br/>${escapeHtml(copy.desc)}</p>
      </div>
      <div class="cas-dialog__actions">
        <button class="cas-btn cas-btn--text" data-action="deny">Deny</button>
        <button class="cas-btn cas-btn--filled" data-action="allow">Allow</button>
      </div>
    `;
    dialog.addEventListener("click", (e) => {
      const action = e.target?.dataset?.action;
      if (!action) return;
      finish(action === "allow");
    });
    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      finish(false);
    });
    document.body.appendChild(dialog);
    dialog.showModal();
  });
}

/** Requests CAS's own OS-level Notification permission (asked once, at first-run setup). */
export async function requestCasNotificationPermission() {
  if (!("Notification" in window)) return "unsupported";
  if (Notification.permission !== "default") return Notification.permission;
  return Notification.requestPermission();
}

/* ---------------------------------------------------------------------
 * Per-app permission grants are stored as `permissions: [...]` directly
 * on each app's entry in casf/CAS/apps/index.json (see hpk-installer.js).
 * These helpers read/update that list for a given app id.
 * ------------------------------------------------------------------- */

/**
 * Both apps and plugins can call CAS.fs.modify / CAS.notify, but they're
 * tracked in two different registry files (casf/CAS/apps/index.json vs
 * casf/CAS/apis/plugins/index.json). callPlugin/bw-manager.js identify a
 * plugin caller with the "plugin:" prefix, which is what routes these
 * two functions to the right file.
 */
function registryPathFor(appId) {
  return appId.startsWith("plugin:")
    ? ["CAS", "apis", "plugins", "index.json"]
    : ["CAS", "apps", "index.json"];
}
function matchesId(entry, appId) {
  const bareId = appId.startsWith("plugin:") ? appId.slice("plugin:".length) : appId;
  return (entry.appId ?? entry.pluginId ?? entry.name) === bareId;
}

export async function getGrantedPermissions(appId) {
  const raw = await fs.readText(registryPathFor(appId));
  const registry = raw ? JSON.parse(raw) : [];
  const entry = registry.find((e) => matchesId(e, appId));
  return new Set(entry?.permissions ?? []);
}

export async function grantPermission(appId, permission) {
  const path = registryPathFor(appId);
  const raw = await fs.readText(path);
  const registry = raw ? JSON.parse(raw) : [];
  const entry = registry.find((e) => matchesId(e, appId));
  if (!entry) return;
  entry.permissions = [...new Set([...(entry.permissions ?? []), permission])];
  await fs.writeFile(path, JSON.stringify(registry, null, 2));
}

/** Settings-app counterpart to grantPermission: turns one permission off for one app/plugin. */
export async function revokePermission(appId, permission) {
  const path = registryPathFor(appId);
  const raw = await fs.readText(path);
  const registry = raw ? JSON.parse(raw) : [];
  const entry = registry.find((e) => matchesId(e, appId));
  if (!entry) return;
  entry.permissions = (entry.permissions ?? []).filter((p) => p !== permission);
  if (permission === PERMISSIONS.USERSPACE_WRITE) entry.userSpaceAccess = [];
  await fs.writeFile(path, JSON.stringify(registry, null, 2));
}

/** Every app (and, separately, every plugin) with its current permission grants — for the Settings app. */
export async function listPermissionSubjects() {
  const [appsRaw, pluginsRaw] = await Promise.all([
    fs.readText(["CAS", "apps", "index.json"]),
    fs.readText(["CAS", "apis", "plugins", "index.json"]),
  ]);
  const apps = (appsRaw ? JSON.parse(appsRaw) : [])
    .filter((e) => e.type === "offline" || e.type === "online")
    .map((e) => ({
      appId: e.appId ?? e.name,
      name: e.name,
      kind: "app",
      permissions: new Set(e.permissions ?? []),
      userSpaceAccess: e.userSpaceAccess ?? [],
      storageQuotaBytes: e.storageQuotaBytes ?? 5_000_000_000,
    }));
  const plugins = (pluginsRaw ? JSON.parse(pluginsRaw) : []).map((e) => ({
    appId: `plugin:${e.pluginId}`,
    name: e.name,
    kind: "plugin",
    permissions: new Set(e.permissions ?? []),
    userSpaceAccess: [],
  }));
  return [...apps, ...plugins];
}
