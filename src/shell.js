/**
 * Mounts the persistent CAS sidebar and main content area.
 */
export function mountShell(root, { onHome, onInstall } = {}) {
  const icons = {
    home: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m4 10 8-6 8 6v9a1 1 0 0 1-1 1h-5v-6h-4v6H5a1 1 0 0 1-1-1z"/></svg>`,
    install: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v12M6 10l6 6 6-6M5 20h14"/></svg>`,
  };

  root.innerHTML = `
    <div class="cas-shell">
      <nav class="cas-sidebar" aria-label="CAS">
        <a class="cas-sidebar__brand" href="#" data-nav="home" aria-label="CAS home">
          <img src="./icons/CAS-96.png" alt="">
        </a>
        <div class="cas-sidebar__group">
          <button class="cas-sidebar__btn is-active" data-nav="home" type="button" title="Home" aria-label="Home">${icons.home}</button>
          ${onInstall ? `<button class="cas-sidebar__btn" data-nav="install" type="button" title="Install app" aria-label="Install app">${icons.install}</button>` : ""}
        </div>
        <div class="cas-sidebar__spacer"></div>
        <span class="cas-sidebar__version">CAS</span>
      </nav>
      <main class="cas-main" id="cas-main"></main>
    </div>
  `;

  const handlers = { home: onHome, install: onInstall };
  const buttons = [...root.querySelectorAll("[data-nav]")];
  for (const button of buttons) {
    button.addEventListener("click", (event) => {
      event.preventDefault();
      const name = button.dataset.nav;
      if (name === "home") setActive(name);
      handlers[name]?.();
    });
  }

  function setActive(name) {
    for (const button of buttons) {
      button.classList.toggle("is-active", button.dataset.nav === name);
    }
  }

  return { main: root.querySelector("#cas-main"), setActive };
}
