# CAS — Cora App Services

Modular reference implementation: `casf` setup, the `.hpk`/`.casplugin`
install pipelines, a ChromeOS-inspired launcher with separate Settings and
Store windows, a browser-native offline-app runtime streamed from the CAS filesystem,
cross-origin isolation, a per-app permission system with a Settings app
to manage (and uninstall) apps and plugins, a signed update system, and
background workers.

## File map

| File | Responsibility |
|---|---|
| `src/fs-manager.js` | `casf` picker, IndexedDB handle persistence, folder scaffolding, dependency downloads, CAS's own Notification permission request |
| `src/pending-launch.js` | Durable stash for File Handling API launches, so a double-clicked `.hpk`/`.casplugin` survives first-run, a re-permission prompt, or the COI reload |
| `src/hpk-installer.js` | `.hpk` parsing, install + permission dialogs, background-worker extraction, update-metadata pinning, registry writes |
| `src/plugin-installer.js` | `.casplugin` parsing, install dialog, writes `api.js`/`main.js` to their two homes |
| `src/permissions.js` | Permission ids/copy, install-time + one-off runtime consent dialogs, per-app/plugin grant storage, HTML-escaping helper |
| `src/update-checker.js` | Fetches `updateUrl`, verifies the new `.hpk`'s signature against the app's pinned public key, applies the update |
| `src/settings-app.js` | Separate-window Settings for apps, accounts, personalization, permissions, lock screen and CAS details |
| `src/app-registry-events.js` | Keeps the launcher in sync when apps are installed, updated or removed in another window |
| `src/bw-manager.js` | Boots every app/plugin background worker at CAS startup (idempotently); routes `CAS.import(x).method()` calls to the right running plugin worker |
| `src/cas-perms-client.js` | Source of the injected `CAS` global (`CAS.fs.*`, `CAS.jobs.*`, `CAS.notify`, `CAS.import`) — runs inside apps, app background workers, and plugin workers |
| `src/cas-perms-bridge.js` | Host-side counterpart: receives `CAS.*` calls over `postMessage`, checks permissions, does the actual filesystem/Notification work |
| `src/launcher.js` | Reads `index.json`, renders the launcher/search UI, dispatches app launches |
| `src/files-app.js`, `src/camera-app.js` | Browse `casf/CAS/userspace` and save camera photos there |
| `src/install-jobs.js` | Tracks live jobs and history; coordinates persistent Store downloads with the service worker |
| `src/offline-runtime.js` | Extracts app files to CAS storage, injects the favicon + `CAS` bridge script + storage shim, and opens the preview iframe shell |
| `src/storage-sync.js` | Per-app storage shim + `key-values.json` read/write |
| `service-worker.js` | Serves the shell and streams `/apps/[appId]/*` files from the persisted CAS folder, downloads Store packages in the background, and stamps COOP/COEP headers |
| `src/coi-serviceworker.js` | Page-context bootstrap: registers `service-worker.js`, reloads at most once, and hands any pending File Handling API launch to `src/pending-launch.js` first |
| `src/app.js` | Entry point: storage gate, launch draining, manual/drag-and-drop installs, boots background workers, mounts the launcher/Settings |
| `styles/theme.css` | ChromeOS-inspired dark/light surfaces, launcher, Settings, dialogs and responsive layout |
| `src/shell.js` | Persistent sidebar (Home, Store, Install, Settings) with a `<main>` content slot |
| `src/uninstall.js` | Stops a running worker, deletes every file an app/plugin's install wrote, drops its registry entry — wired into Settings |
| `store/` | App catalog and installer UI, mounted directly in CAS's Store window |
| `index.html`, `manifest.json` | Shell page and PWA manifest (`file_handlers` for `.hpk`/`.casplugin`, stable `id`, `launch_handler: focus-existing`) |
| `enterprise-policy/webapp-settings.sample.json` | Sample Chromium `WebAppSettings` policy for managed Cora OS devices — makes CAS start on login automatically, no per-user step |

Application modules live under `src/`, stylesheets under `styles/`, and
the Store module under `store/src/`. The shell loads the Store directly and
opens it and Settings in their own CAS windows.

Store package downloads run in CAS's service worker and are persisted as
16 MiB Cache Storage chunks, so closing the Store window does not cancel
an active download and interrupted ranges can resume. Large HPK archives
are read from their central directory and extracted as streams to avoid
buffering the entire package in memory. CAS installs the completed package
from its main window and still asks for the usual install and permission
confirmations. Settings > Jobs lets you pause, resume, or delete
saved downloads. The temporary downloaded package is removed after its
contents are installed; app files remain in `casf/CAS/apps/[appId]`. If no
main CAS window is open when the download finishes, the package waits until
CAS is opened again. Browser shutdown or
operating-system suspension may pause service-worker work.

## How permissions work

A `.hpk` manifest can declare `"permissions": ["notif", "app_storage", "background_workers"]`
and, for a background worker, `"Background_Worker": "sw.js"` (naming a script
inside the archive). At install time, `hpk-installer.js` shows one dialog for
the app itself and a second listing exactly the permissions it asked for —
nothing implicit. If an app calls `CAS.notify()` / `CAS.fs.modify()` at
runtime without having declared the matching permission, it gets a one-off
consent prompt instead of a hard failure. The legacy `filesystem` permission
allows writes outside the protected `CAS/` tree and top-level `apps/` directory. New apps should use
`app_storage`: `CAS.fs.modify(path, content)`, `CAS.fs.read(path)`, and
`CAS.fs.list(path)` are scoped to `casf/CAS/apps/storage/[appname]/` and
default to a 5 GB per-app limit.
When needed, CAS removes the oldest files in that app's private storage and
records the removed paths in Settings > Jobs. Apps can call
`CAS.fs.requestUserSpaceAccess()` from a user action to ask the user to
choose a folder in `casf/CAS/userspace`, then use
`CAS.fs.writeUserSpace(folderPath, filePath, content)` to write only in the
selected folder.
Existing `casf/userspace` files are merged into `casf/CAS/userspace` during
CAS startup. App storage reads fall back to the legacy `casf/CAS/apps/[appname]`
location and copy files into the new private-storage directory when space
permits. An app can call `CAS.fs.requestAppStorage(bytes)` to request a larger
limit; CAS asks for the app-storage permission if needed and then asks the user
to approve a per-app limit up to 100 GB (no disk space is reserved).

CAS tracks download, installation, app-launch, background-service, and
plugin jobs in Settings > Jobs. Running jobs are yellow, failed jobs red,
successful jobs green, and paused/stopped/scheduled jobs gray. Plugins can use
`CAS.jobs.create`, `update`, `complete`, `fail`, and `stop` to report task
progress, and `CAS.jobs.schedule({ name, method, args, intervalMs })` to run a
plugin method on a timer while CAS is active. Scheduled jobs are re-registered
when the plugin starts after a CAS restart.

The **Settings app** (gear icon in the shell) lists every installed app
and plugin with checkboxes for each permission, backed by the same
`grantPermission`/`revokePermission` calls the install-time dialogs use.
Unchecking "Run in the background" for an app also terminates its running
worker immediately, not just future calls — see `bw-manager.js`'s
`syncAppWorkerState`.

## The update system

A `.hpk` manifest can additionally declare:

```json
{
  "updateUrl": "https://example.com/myapp/update.json",
  "publicKey": "<base64 SPKI DER, ECDSA P-256>",
  "version": "1.0.0"
}
```

`publicKey` is **pinned at first install** and never changes on an update —
publishing a new key means publishing a new app identity, not rotating an
old one. Without both `updateUrl` and a valid `publicKey`, auto-update is
silently disabled for that app (logged, not fatal) rather than falling back
to unsigned updates.

`updateUrl` must serve JSON in this shape:

```json
{
  "version": "1.2.0",
  "hpkUrl": "https://example.com/myapp/myapp-1.2.0.hpk",
  "signature": "<base64 ECDSA P-256 / SHA-256 signature over the .hpk file's raw bytes>",
  "notes": "What changed in this version"
}
```

The publisher signs the `.hpk` file's raw bytes with the private half of the
pinned key (any offline tooling — `openssl`, Web Crypto in a build script,
etc.) and serves the base64 signature alongside the download URL.
`update-checker.js` fetches `updateUrl`, compares `version` against what's
installed, downloads `hpkUrl` only if newer, and verifies the signature
against the *pinned* key before ever reinstalling — an update response can
say anything about itself except supply its own key. Only permissions the
new version added beyond what was already granted get a fresh consent
dialog; existing grants carry forward untouched.

## How background workers and plugins work

An app's declared `Background_Worker` script is copied to `casf/CAS/bws/[app]/sw.js`
(not the app's own install folder) if — and only if — the background
permission was granted. A `.casplugin` package's `main.js` + `api.js` go to
`casf/CAS/bws/plugins/[name]/` and always run, no separate permission step:
installing a plugin is the consent, per spec. `bw-manager.js` boots every
qualifying worker (idempotently — safe to call `bootAll()` repeatedly)
whenever `app.js`'s `main()` runs.

`api.js`'s convention: it should assign `self.PLUGIN_API = { methodName(...) {...}, ... }`.
A guest app calling `CAS.import("helloworld")` gets back a `Proxy` — not a
promise — so `CAS.import("helloworld").alert("hi")` works directly; each
method call is relayed to the live `helloworld` background worker and
resolves once it responds.

## Cross-origin isolation

`coi-serviceworker.js` is vendored into `casf/CAS/sys/api/3rd-party/` like
`jszip.js` for version-pinning, but the copy that's actually *registered* is
the one shipped next to `index.html`. It reloads **at most once** per tab (a
second failed attempt would loop forever) and, before that reload, hands any
pending File Handling API launch to `pending-launch.js` — otherwise a
double-clicked `.hpk` that triggers the very first load would have its
launch params silently discarded by the isolation reload itself.

The browser-native preview layer uses `/apps/[appId]/index.html` as a
virtual mount point for each offline app. The service worker streams each
requested file from the persisted `casf` folder handle, sends `no-store`
headers, supports byte ranges, and falls back to the app's `index.html` for
SPA-style deep links. Installed app files are not duplicated into browser
Cache Storage; old `cas-app-*` caches are purged before launching apps. The
popup host stays at `about:blank`, while its same-origin iframe uses the
virtual app route needed for filesystem streaming. Legacy `assets.zip` files
are extracted into the app folder on launch and removed after successful
extraction.

## Launcher, Settings and account backup

The launcher has a searchable app grid, drag-to-reorder support, built-in
Files and Camera apps, and a direct Store entry. Files browses
`casf/CAS/userspace` in its own white-and-yellow window; Camera opens in its
own monochrome capture window and saves photos to `casf/CAS/userspace/photos`.
Installations run without blocking the app grid, and Settings > Jobs
shows progress, download controls, and recent storage cleanup. Settings and
Store open in separate CAS windows. Settings includes app uninstall and
signed updates, permission controls, a local profile, theme/wallpaper/
cursor choices, and a CAS-only welcome lock screen. These appearance and
profile settings affect CAS in this browser; the web app cannot change
host OS accounts, wallpapers, cursors or device security. Settings > About
shows the CAS shell version, the active service-worker version, and a
changelog.

JXO sign-in is opt-in. When a user presses **Back up app list**, CAS uses
`https://jxoj.github.io/Jxo/sdk.js` to store installed-app metadata in the
user's JXO app data. CAS does not upload app binaries, and strips URL query
strings and fragments from saved links so temporary signed download tokens
are not sent with the backup. JXO's own `ts.json` allowlist controls which
sites may authenticate; Settings checks that allowlist and reports when
the current CAS hostname must first be added by the JXO site owner.

## Uninstalling

Settings lists an **Uninstall** button next to each app/plugin's
permissions. It stops any running background worker first, then removes
every directory that app/plugin's install wrote (`CAS/apps/[id]`,
`CAS/apps/assets/[id]`, `CAS/apps/runtime/[id]`,
`CAS/apps/localstorage/[id]`, `CAS/bws/[id]` for an app, plus its private
`CAS/apps/storage/[id]` storage; `CAS/apis/plugins/[id]`,
`CAS/bws/plugins/[id]` for a plugin), and
drops its registry entry last — so a failure partway through still leaves
the app visible rather than silently orphaned on disk. See `src/uninstall.js`.

## Security

This is meant to run as an open ecosystem — third-party `.hpk`/`.casplugin`
authors, not just a trusted first party — so the things worth calling out
explicitly:

- **`CAS.fs.modify` blocks the `CAS/` tree**. An app that
  could still reach `CAS/apps/index.json`
  could rewrite its own (or another app's) granted permissions, which would
  make the whole permission system pointless. App-private writes go through
  the bridge and are restricted to the caller's own `CAS/apps/storage/[appname]/` folder.
- **Path traversal is rejected, not clamped**, both in `CAS.fs.modify`
  (`cas-perms-bridge.js`) and while extracting `assets.zip` in
  `offline-runtime.js`. App URLs are decoded and checked before the service
  worker reads a path from disk. A path that tries to climb above its root is
  dropped outright rather than silently reinterpreted.
- **Dialog content is HTML-escaped.** Manifest fields like an app's `name`
  are attacker-controlled strings that end up in the CAS shell's own
  `innerHTML` (permission dialogs, Settings). `permissions.js` exports
  `escapeHtml` and everything interpolates through it.
- **`postMessage` responses are pinned to the app's actual served origin**,
  not sent with `"*"`, so a reply — which can carry file contents or a
  plugin's `api.js` source — can't leak to wherever a reused window happens
  to navigate next.
- **Size caps** on the number and decompressed size of packaged asset
  entries, individual legacy filesystem writes, and the default 5 GB per-app
  storage quota guard against zip bombs and disk-fill DoS. There is no
  total `.hpk` archive-size limit.
- **Update signatures are non-negotiable**: no `publicKey` pinned at install
  means no auto-update path exists for that app at all — there's no
  "unsigned but allowed" tier.

Everything else — the `.hpk`/`.casplugin` formats, the `casf` folder layout,
`assets.zip` packaging, and the per-app storage shim — runs entirely
client-side, no build step required.
 

CAS