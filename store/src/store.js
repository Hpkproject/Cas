import {
  createInstallJob,
  failInstallJob,
  listInstallJobs,
  pauseInstallJob,
  resumeInstallJob,
  startBackgroundDownload,
  subscribeToInstallJobs,
} from "../../src/install-jobs.js";

const catalogUrl = new URL("https://hpkproject.github.io/Cora-Appstore/apps.json", import.meta.url);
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
  const catalogId = String(app.id ?? "");
  const currentJob = catalogId && listInstallJobs().find((job) => job.catalogId === catalogId);
  if (currentJob) {
    installButton.dataset.jobId = currentJob.id;
    if (currentJob.status === "complete") {
      installButton.textContent = "Installed";
      installButton.disabled = true;
    } else if (currentJob.status === "paused") {
      installButton.textContent = "Resume download";
      installButton.title = currentJob.detail;
    } else if (currentJob.status === "running") {
      installButton.textContent = currentJob.phase;
      installButton.disabled = true;
      if (isDownloadingPhase(currentJob.phase)) {
        startBackgroundDownloadForApp(app, currentJob.id).catch((error) => {
          failInstallJob(currentJob.id, error);
          console.error("[CAS Store] couldn't resume background download:", error);
        });
      }
    } else if (currentJob.status === "failed") {
      installButton.textContent = "Try again";
      installButton.title = currentJob.detail;
    }
  }
  installButton.addEventListener("click", () => installFromCatalog(app, installButton));
  subscribeToInstallJobs((jobs) => {
    const job = jobs.find((entry) => entry.id === installButton.dataset.jobId);
    if (!job) return;
    if (job.status === "complete") {
      installButton.textContent = "Installed";
      installButton.disabled = true;
    } else if (job.status === "failed" || job.status === "cancelled") {
      installButton.textContent = job.status === "failed" ? "Install failed" : "Install app";
      installButton.disabled = false;
      if (job.detail) installButton.title = job.detail;
    } else if (job.status === "paused") {
      installButton.textContent = "Resume download";
      installButton.disabled = false;
      installButton.title = job.detail;
    } else {
      installButton.textContent = job.progress === null
        ? job.phase
        : `${job.phase} ${job.progress}%`;
      installButton.disabled = true;
    }
  });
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
  const sourceUrl = new URL(app.hpk, storeBase).href;
  const catalogId = String(app.id ?? "");
  const existingJob = catalogId && listInstallJobs().find((job) =>
    job.catalogId === catalogId && (job.status === "running" || job.status === "paused")
  );
  if (existingJob) {
    button.dataset.jobId = existingJob.id;
    if (existingJob.status === "running") {
      button.textContent = existingJob.phase;
      button.disabled = true;
      return;
    }
  }
  const jobId = existingJob?.id ?? createInstallJob(app.name || app.id || "App", "Starting download", {
    catalogId,
    category: "download",
  });
  button.dataset.jobId = jobId;
  button.disabled = true;
  button.textContent = existingJob ? "Resuming download..." : "Starting download...";
  button.removeAttribute("title");
  if (existingJob) resumeInstallJob(jobId);
  try {
    await startBackgroundDownloadForApp(app, jobId);
  } catch (error) {
    if (existingJob) pauseInstallJob(jobId, error);
    else failInstallJob(jobId, error);
    console.error("[CAS Store] installation failed:", error);
    button.textContent = "Install failed";
    button.disabled = false;
    button.title = error.message;
  }
}

function isDownloadingPhase(phase) {
  return phase === "Starting download" ||
    phase === "Checking resumable download" ||
    phase === "Downloading package" ||
    phase.startsWith("Retrying ");
}

function startBackgroundDownloadForApp(app, jobId) {
  const id = String(app.id || "app").replace(/[^a-zA-Z0-9._-]/g, "-");
  return startBackgroundDownload({
    jobId,
    name: app.name || app.id || "App",
    url: new URL(app.hpk, storeBase).href,
    filename: `${id}.hpk`,
    catalogId: String(app.id ?? ""),
  });
}
