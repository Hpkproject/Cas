/**
 * Renders the CAS app grid and dispatches app launches.
 */
import { fs } from "./fs-manager.js";
import { launchOfflineApp } from "./offline-runtime.js";

const BUILT_IN_APPS = [
  {
    id: "store",
    name: "Store",
    icon: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8h16l-1 12H5L4 8Z"/><path d="M9 9V6a3 3 0 0 1 6 0v3"/></svg>`,
  },
  {
    id: "settings",
    name: "Settings",
    icon: `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="m19.4 15 .1.1 1.4 1.1-1.5 2.6-1.7-.7a8 8 0 0 1-1.5.9l-.3 1.8h-3l-.3-1.8a8 8 0 0 1-1.5-.9l-1.7.7-1.5-2.6 1.4-1.1a7 7 0 0 1 0-1.8l-1.4-1.1 1.5-2.6 1.7.7a8 8 0 0 1 1.5-.9l.3-1.8h3l.3 1.8a8 8 0 0 1 1.5.9l1.7-.7 1.5 2.6-1.4 1.1a7 7 0 0 1 0 1.7Z" transform="translate(-1 -1) scale(1.08)"/></svg>`,
  },
];

export async function mountLauncher(container, { onStore, onSettings } = {}) {
  container.innerHTML = `
    <div class="cas-launcher">
      <header class="cas-launcher__header">
        <h1>Apps</h1>
        <label class="cas-launcher__search-wrap">
          <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.8" cy="10.8" r="6.8"/><path d="m16 16 4 4"/></svg>
          <input class="cas-search" type="search" placeholder="Search apps" aria-label="Search apps">
        </label>
      </header>
      <section class="cas-launcher__section" aria-label="Apps">
        <div class="cas-grid" role="list"></div>
        <p class="cas-empty" hidden>No installed apps.</p>
        <p class="cas-no-results" hidden>No apps match that search.</p>
      </section>
    </div>
  `;

  const searchInput = container.querySelector(".cas-search");
  const grid = container.querySelector(".cas-grid");
  const emptyState = container.querySelector(".cas-empty");
  const noResults = container.querySelector(".cas-no-results");
  let apps = [];
  let dragged = null;
  const iconUrls = new Set();
  const document = container.ownerDocument;

  async function refresh() {
    apps = await loadRegistry();
    renderGrid(searchInput.value);
  }

  function createBuiltInCard(app) {
    const button = document.createElement("button");
    button.className = "cas-app cas-app--builtin";
    button.type = "button";
    button.dataset.name = app.name.toLowerCase();
    const icon = document.createElement("span");
    icon.className = `cas-app__icon-wrap cas-app__icon-wrap--${app.id}`;
    icon.innerHTML = app.icon;
    const name = document.createElement("span");
    name.className = "cas-app__name";
    name.textContent = app.name;
    button.append(icon, name);
    button.addEventListener("click", () => {
      if (app.id === "store") onStore?.();
      else onSettings?.();
    });
    return button;
  }

  function renderGrid(query) {
    iconUrls.forEach((url) => URL.revokeObjectURL(url));
    iconUrls.clear();
    const q = query.trim().toLowerCase();
    const builtIns = BUILT_IN_APPS.filter((app) => !q || app.name.toLowerCase().includes(q));
    const filtered = q ? apps.filter((app) => app.name.toLowerCase().includes(q)) : apps;

    grid.replaceChildren();
    emptyState.hidden = apps.length !== 0 || q !== "";
    noResults.hidden = !q || builtIns.length + filtered.length !== 0;
    for (const app of builtIns) grid.appendChild(createBuiltInCard(app));

    for (const app of filtered) {
      const button = document.createElement("button");
      button.className = "cas-app";
      button.type = "button";
      button.draggable = !q;
      button.dataset.appKey = app.appId ?? app.name;
      button.dataset.name = app.name.toLowerCase();

      const icon = document.createElement("span");
      icon.className = "cas-app__icon-wrap";
      const fallback = document.createElement("span");
      fallback.className = "cas-app__icon-fallback";
      fallback.textContent = app.name.slice(0, 1).toUpperCase();
      const image = document.createElement("img");
      image.className = "cas-app__icon";
      image.alt = "";
      image.hidden = true;
      image.addEventListener("load", () => {
        fallback.hidden = true;
        image.hidden = false;
      });
      icon.append(fallback, image);

      const name = document.createElement("span");
      name.className = "cas-app__name";
      name.textContent = app.name;
      button.append(icon, name);
      button.addEventListener("click", () => launchApp(app));
      grid.appendChild(button);

      resolveIconSrc(app).then((src) => {
        if (!src) return;
        if (!grid.contains(image)) {
          URL.revokeObjectURL(src);
          return;
        }
        iconUrls.add(src);
        image.src = src;
      });
    }
  }

  grid.addEventListener("dragstart", (event) => {
    dragged = event.target.closest(".cas-app[data-app-key]");
    if (!dragged?.draggable) return;
    dragged.classList.add("is-dragging");
    if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
  });
  grid.addEventListener("dragend", async () => {
    if (!dragged) return;
    dragged.classList.remove("is-dragging");
    dragged = null;
    await saveAppOrder([...grid.querySelectorAll(".cas-app[data-app-key]")].map((card) => card.dataset.appKey));
  });
  grid.addEventListener("dragover", (event) => {
    event.preventDefault();
    const target = event.target.closest(".cas-app[data-app-key]");
    if (!dragged || !target || target === dragged) return;
    const rect = target.getBoundingClientRect();
    grid.insertBefore(dragged, event.clientY < rect.top + rect.height / 2 ? target : target.nextSibling);
  });
  searchInput.addEventListener("input", () => renderGrid(searchInput.value));
  searchInput.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      searchInput.value = "";
      renderGrid("");
    }
  });

  await refresh();
  return {
    refresh,
    destroy() {
      iconUrls.forEach((url) => URL.revokeObjectURL(url));
    },
  };
}

async function saveAppOrder(order) {
  const raw = await fs.readText(["CAS", "apps", "index.json"]);
  const registry = raw ? JSON.parse(raw) : [];
  const rank = new Map(order.map((key, index) => [key, index]));
  registry.sort((a, b) => (rank.get(a.appId ?? a.name) ?? 99999) - (rank.get(b.appId ?? b.name) ?? 99999));
  await fs.writeFile(["CAS", "apps", "index.json"], JSON.stringify(registry, null, 2));
}

async function loadRegistry() {
  const raw = await fs.readText(["CAS", "apps", "index.json"]);
  return raw ? JSON.parse(raw) : [];
}

async function resolveIconSrc(app) {
  if (app.type !== "offline") return null;
  try {
    const dir = await fs.getDir(["CAS", "apps", app.appId]);
    const fileHandle = await dir.getFileHandle("icon.png");
    return URL.createObjectURL(await fileHandle.getFile());
  } catch {
    return null;
  }
}

async function launchApp(app) {
  if (app.type === "online") {
    window.open(app.url, "_blank", "noopener,noreferrer");
    return;
  }
  try {
    await launchOfflineApp(app);
  } catch (error) {
    console.error(`[CAS] launch of "${app.name}" failed:`, error);
    alert(`Couldn't launch "${app.name}": ${error.message}`);
  }
}
