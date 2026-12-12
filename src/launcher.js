/**
 * Renders the CAS app grid and dispatches app launches.
 */
import { fs } from "./fs-manager.js";
import { launchOfflineApp } from "./offline-runtime.js";

const BUILT_IN_APPS = [
  {
    id: "store",
    name: "Store",
  },
  {
    id: "settings",
    name: "Settings",
  },
  { id: "files", name: "Files" },
  { id: "camera", name: "Camera" },
];

const BUILT_IN_ICONS = {
  files: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h5l2 2h8A1.5 1.5 0 0 1 21 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z"/><path d="M3 10h18"/></svg>`,
  camera: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7.5h3l1.5-2h7L17 7.5h3A1.5 1.5 0 0 1 21.5 9v9a1.5 1.5 0 0 1-1.5 1.5H4A1.5 1.5 0 0 1 2.5 18V9A1.5 1.5 0 0 1 4 7.5Z"/><circle cx="12" cy="13" r="3.5"/></svg>`,
};

export async function mountLauncher(container, { onStore, onSettings, onFiles, onCamera } = {}) {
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
    iconUrls.forEach((url) => URL.revokeObjectURL(url));
    iconUrls.clear();
    grid.replaceChildren();
    for (const app of BUILT_IN_APPS) grid.appendChild(createBuiltInCard(app));
    for (const app of apps) grid.appendChild(createAppCard(app));
    renderGrid(searchInput.value);
  }

  function createBuiltInCard(app) {
    const button = document.createElement("button");
    button.className = "cas-app cas-app--builtin";
    button.type = "button";
    button.dataset.name = app.name.toLowerCase();
    const icon = document.createElement("span");
    icon.className = `cas-app__icon-wrap cas-app__icon-wrap--${app.id}`;
    if (BUILT_IN_ICONS[app.id]) {
      icon.innerHTML = BUILT_IN_ICONS[app.id];
    } else {
      const image = document.createElement("img");
      image.className = "cas-app__icon";
      image.src = new URL(`../icons/apps/${app.id}.png`, import.meta.url);
      image.alt = "";
      image.addEventListener("error", () => { image.hidden = true; });
      icon.append(image);
    }
    const name = document.createElement("span");
    name.className = "cas-app__name";
    name.textContent = app.name;
    button.append(icon, name);
    button.addEventListener("click", () => {
      if (app.id === "store") onStore?.();
      else if (app.id === "settings") onSettings?.();
      else if (app.id === "files") onFiles?.();
      else if (app.id === "camera") onCamera?.();
    });
    return button;
  }

  function createAppCard(app) {
    const button = document.createElement("button");
    button.className = "cas-app";
    button.type = "button";
    button.draggable = true;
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

    resolveIconSrc(app).then((src) => {
      if (!src) return;
      if (!grid.contains(image)) {
        URL.revokeObjectURL(src);
        return;
      }
      iconUrls.add(src);
      image.src = src;
    });
    return button;
  }

  function renderGrid(query) {
    const q = query.trim().toLowerCase();
    let visible = 0;
    for (const card of grid.children) {
      card.hidden = Boolean(q) && !card.dataset.name.includes(q);
      if (card.hasAttribute("data-app-key")) card.draggable = !q;
      if (!card.hidden) visible += 1;
    }
    emptyState.hidden = apps.length !== 0 || q !== "";
    noResults.hidden = !q || visible !== 0;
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
