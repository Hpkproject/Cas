import { fs } from "./fs-manager.js";

const FILES_ICON = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M3 10h18"/></svg>`;
const FOLDER_ICON = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>`;
const FILE_ICON = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 3h8l5 5v13H6z"/><path d="M14 3v6h5M9 14h7m-7 3h7"/></svg>`;
const PHOTO_ICON = `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="9" cy="10" r="1.5"/><path d="m5 17 5-5 3 3 2-2 4 4"/></svg>`;

export async function mountFilesApp(root, { onBack } = {}) {
  let path = [];
  let generation = 0;
  root.innerHTML = `
    <main class="cas-files">
      <aside class="cas-files__sidebar">
        <div class="cas-files__brand">${FILES_ICON}<span>Files</span></div>
        <p class="cas-files__section-label">PLACES</p>
        <button class="cas-files__place is-active" type="button" data-place="home">
          ${FOLDER_ICON}<span>My files</span>
        </button>
        <button class="cas-files__place" type="button" data-place="photos">
          ${PHOTO_ICON}<span>Photos</span>
        </button>
        <div class="cas-files__sidebar-bottom">
          <span class="cas-files__storage-dot"></span>
          <span>Stored on this device</span>
        </div>
      </aside>
      <section class="cas-files__main">
        <header class="cas-files__topbar">
          <div class="cas-files__window-controls" aria-hidden="true"><i></i><i></i><i></i></div>
          <button class="cas-files__close" type="button" aria-label="Close Files" title="Close Files">×</button>
        </header>
        <div class="cas-files__content">
          <div class="cas-files__heading-row">
            <div>
              <p class="cas-files__eyebrow">YOUR SPACE</p>
              <h1 class="cas-files__title">My files</h1>
            </div>
            <label class="cas-files__search">
              <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.8" cy="10.8" r="6.8"/><path d="m16 16 4 4"/></svg>
              <input type="search" placeholder="Search this folder" aria-label="Search files">
            </label>
          </div>
          <nav class="cas-files__breadcrumbs" aria-label="Folder path"></nav>
          <div class="cas-files__toolbar">
            <span class="cas-files__count" aria-live="polite"></span>
            <button class="cas-files__refresh" type="button">Refresh</button>
          </div>
          <p class="cas-files__status" role="status"></p>
          <div class="cas-files__grid" aria-label="Files and folders"></div>
          <footer class="cas-files__footer"><span>CAS Files</span><span>casf/CAS/userspace</span></footer>
        </div>
      </section>
    </main>
  `;

  const heading = root.querySelector(".cas-files__title");
  const status = root.querySelector(".cas-files__status");
  const grid = root.querySelector(".cas-files__grid");
  const count = root.querySelector(".cas-files__count");
  const search = root.querySelector(".cas-files__search input");
  const breadcrumbs = root.querySelector(".cas-files__breadcrumbs");
  root.querySelector(".cas-files__close").addEventListener("click", () => onBack?.());
  root.querySelector(".cas-files__refresh").addEventListener("click", render);
  root.querySelectorAll("[data-place]").forEach((button) => {
    button.addEventListener("click", () => {
      path = button.dataset.place === "photos" ? ["photos"] : [];
      search.value = "";
      root.querySelectorAll("[data-place]").forEach((place) =>
        place.classList.toggle("is-active", place === button)
      );
      render();
    });
  });
  search.addEventListener("input", () => renderEntries());

  async function render() {
    const request = ++generation;
    heading.textContent = path[0] === "photos" ? "Photos" : path.at(-1) || "My files";
    status.textContent = "Loading your files…";
    count.textContent = "";
    grid.replaceChildren();
    renderBreadcrumbs();
    try {
      const entries = await fs.listDirectory(["CAS", "userspace", ...path]);
      if (request !== generation) return;
      grid.dataset.entries = JSON.stringify(entries);
      renderEntries(entries);
      status.textContent = "";
      count.textContent = `${entries.length} ${entries.length === 1 ? "item" : "items"}`;
    } catch (error) {
      console.error("[CAS Files] couldn't read userspace:", error);
      status.textContent = `Couldn't open this folder: ${error.message}`;
    }
  }

  function renderEntries(entries = JSON.parse(grid.dataset.entries || "[]")) {
    const query = search.value.trim().toLowerCase();
    const visible = entries.filter((entry) => entry.name.toLowerCase().includes(query));
    grid.replaceChildren();
    if (!visible.length) {
      status.textContent = query ? "No files match your search." : "This folder is empty.";
      count.textContent = "0 items";
      return;
    }
    status.textContent = "";
    count.textContent = `${visible.length} ${visible.length === 1 ? "item" : "items"}`;
    if (path.length) {
      grid.append(makeCard("folder", "..", "Go up one folder", () => {
        path.pop();
        render();
      }));
    }
    visible.forEach((entry) => {
      const nextPath = [...path, entry.name];
      grid.append(makeCard(
        entry.kind === "directory" ? "folder" : "file",
        entry.name,
        entry.kind === "directory" ? "Folder" : "Click to download",
        async () => {
          if (entry.kind === "directory") {
            path = nextPath;
            render();
          } else {
            await downloadFile(nextPath);
          }
        }
      ));
    });
  }

  function renderBreadcrumbs() {
    breadcrumbs.replaceChildren();
    const segments = [{ label: "My files", path: [] }, ...path.map((name, index) => ({
      label: name,
      path: path.slice(0, index + 1),
    }))];
    segments.forEach((segment, index) => {
      if (index) {
        const divider = root.ownerDocument.createElement("span");
        divider.textContent = "/";
        breadcrumbs.append(divider);
      }
      const button = root.ownerDocument.createElement("button");
      button.type = "button";
      button.textContent = segment.label;
      button.addEventListener("click", () => {
        path = segment.path;
        search.value = "";
        render();
      });
      breadcrumbs.append(button);
    });
  }

  function makeCard(kind, name, detail, onClick) {
    const button = root.ownerDocument.createElement("button");
    button.type = "button";
    button.className = `cas-files__card cas-files__card--${kind}`;
    const icon = root.ownerDocument.createElement("span");
    icon.className = "cas-files__card-icon";
    icon.innerHTML = kind === "folder" ? FOLDER_ICON : FILE_ICON;
    const title = root.ownerDocument.createElement("strong");
    title.textContent = name;
    const subtitle = root.ownerDocument.createElement("small");
    subtitle.textContent = detail;
    button.append(icon, title, subtitle);
    button.addEventListener("click", onClick);
    return button;
  }

  await render();
}

async function downloadFile(segments) {
  const file = await fs.readFile(["CAS", "userspace", ...segments]);
  if (!file) return;
  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = url;
  link.download = segments.at(-1);
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
