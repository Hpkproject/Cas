import { installHpk } from "../../src/hpk-installer.js";
import { announceAppRegistryChange } from "../../src/app-registry-events.js";

const catalogUrl = new URL("../apps.json", import.meta.url);
const storeBase = new URL("../", import.meta.url);

export async function mountStore(root) {
  root.innerHTML = `
    <main class="cas-store-page">
      <header class="cas-store-header">
        <div class="cas-store-brand">
          <img class="store-logo" src="${new URL("./store-icon.svg", storeBase)}" alt="">
          <h1>Store</h1>
        </div>
      </header>
      <section class="cas-store-catalog" aria-label="App catalog">
        <div class="cas-store-toolbar">
          <h2>Apps</h2>
          <label class="cas-store-search">
            <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.8" cy="10.8" r="6.8"/><path d="m16 16 4 4"/></svg>
            <input id="cas-store-search" type="search" placeholder="Search apps" aria-label="Search apps">
          </label>
        </div>
        <p class="cas-store-status" id="cas-store-status" role="status">Loading catalog...</p>
        <div class="cas-store-grid" id="cas-store-apps"></div>
        <p class="cas-store-empty" id="cas-store-empty" hidden>No apps match your search.</p>
      </section>
    </main>
  `;

  const container = root.querySelector("#cas-store-apps");
  const status = root.querySelector("#cas-store-status");
  const search = root.querySelector("#cas-store-search");
  const empty = root.querySelector("#cas-store-empty");
  try {
    const response = await fetch(catalogUrl, { cache: "no-store" });
    if (!response.ok) throw new Error(`Catalog unavailable (${response.status}).`);
    const data = await response.json();
    const apps = Array.isArray(data) ? data : data.apps;
    if (!Array.isArray(apps)) throw new Error("The catalog has an invalid format.");
    if (!apps.length) {
      status.textContent = "No apps are published yet.";
      return;
    }

    container.replaceChildren(...apps.map(createAppCard));
    const cards = [...container.children];
    status.hidden = true;
    search.addEventListener("input", () => {
      const query = search.value.trim().toLowerCase();
      let visible = 0;
      for (const card of cards) {
        const matches = card.dataset.searchText.includes(query);
        card.hidden = !matches;
        if (matches) visible += 1;
      }
      empty.hidden = visible !== 0;
    });
  } catch (error) {
    console.error("[CAS Store] catalog load failed:", error);
    status.textContent = `Couldn't load the catalog: ${error.message}`;
    status.classList.add("is-error");
  }
}

function createAppCard(app) {
  const card = document.createElement("article");
  card.className = "store-card";
  card.dataset.searchText = `${app.name ?? ""} ${app.description ?? ""}`.toLowerCase();

  const visual = document.createElement("div");
  visual.className = "store-card__visual";
  const icon = document.createElement("img");
  icon.src = new URL(app.icon || "./store-icon.svg", storeBase);
  icon.alt = "";
  icon.addEventListener("error", () => {
    icon.src = new URL("./store-icon.svg", storeBase);
  }, { once: true });
  visual.append(icon);

  const body = document.createElement("div");
  body.className = "store-card__body";
  const title = document.createElement("h3");
  title.textContent = app.name ?? "Untitled app";
  body.append(title);

  const actions = document.createElement("div");
  actions.className = "store-card__actions";
  const installButton = document.createElement("button");
  installButton.className = "store-button store-button--primary";
  installButton.type = "button";
  installButton.textContent = "Install app";
  installButton.disabled = typeof app.hpk !== "string" || app.hpk.length === 0;
  installButton.addEventListener("click", () => installFromCatalog(app, installButton));
  actions.append(installButton);
  if (app.updateUrl) actions.append(createUpdateButton(app));

  card.append(visual, body, actions);
  return card;
}

function createUpdateButton(app) {
  const button = document.createElement("button");
  button.className = "store-button store-button--secondary";
  button.type = "button";
  button.textContent = "Check for updates";
  let updateHpk = null;
  button.addEventListener("click", async () => {
    if (updateHpk) {
      await installFromCatalog({ id: app.id, hpk: updateHpk }, button);
      return;
    }

    button.disabled = true;
    try {
      const response = await fetch(new URL(app.updateUrl, storeBase), { cache: "no-store" });
      if (!response.ok) throw new Error(`Update check failed (${response.status}).`);
      const update = await response.json();
      if (update.version && update.hpk) {
        updateHpk = update.hpk;
        button.textContent = `Install ${update.version}`;
      } else {
        button.textContent = "No update available";
      }
    } catch (error) {
      console.error("[CAS Store] update check failed:", error);
      button.textContent = "Update check failed";
      button.title = error.message;
    } finally {
      button.disabled = false;
    }
  });
  return button;
}

async function installFromCatalog(app, button) {
  if (!app?.hpk) return;
  button.disabled = true;
  button.textContent = "Installing...";
  button.removeAttribute("title");
  try {
    const sourceUrl = new URL(app.hpk, storeBase).href;
    const response = await fetch(sourceUrl, { credentials: "same-origin" });
    if (!response.ok) throw new Error(`HPK request failed (${response.status}).`);
    const blob = await response.blob();
    const file = new File([blob], `${app.id || "app"}.hpk`, { type: "application/octet-stream" });
    const installed = await installHpk(file, { sourceUrl });
    if (installed) {
      button.textContent = "Installed";
      announceAppRegistryChange();
      return;
    }
    button.textContent = "Install app";
  } catch (error) {
    console.error("[CAS Store] installation failed:", error);
    button.textContent = "Install failed";
    button.title = error.message;
  } finally {
    button.disabled = button.textContent === "Installed";
  }
}
