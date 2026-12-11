const DATABASE_NAME = "cas-appearance-media";
const STORE_NAME = "backgrounds";
const MEDIA_KEYS = new Set(["desktop", "lockscreen"]);
const generations = new WeakMap();

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE_NAME);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Couldn't open background storage."));
    request.onblocked = () => reject(new Error("Background storage is blocked by another CAS window."));
  });
}

function assertMediaKey(key) {
  if (!MEDIA_KEYS.has(key)) throw new TypeError("Invalid background media key.");
}

export async function saveAppearanceMedia(key, blob) {
  assertMediaKey(key);
  if (!(blob instanceof Blob)) throw new TypeError("Background media must be a file.");
  const database = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, "readwrite");
    transaction.objectStore(STORE_NAME).put(blob, key);
    transaction.oncomplete = () => {
      database.close();
      resolve();
    };
    transaction.onerror = () => {
      database.close();
      reject(transaction.error ?? new Error("Couldn't save background media."));
    };
    transaction.onabort = () => {
      database.close();
      reject(transaction.error ?? new Error("Background media storage was interrupted."));
    };
  });
}

export async function readAppearanceMedia(key) {
  assertMediaKey(key);
  const database = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, "readonly");
    const request = transaction.objectStore(STORE_NAME).get(key);
    let result = null;
    request.onsuccess = () => { result = request.result ?? null; };
    transaction.oncomplete = () => {
      database.close();
      resolve(result);
    };
    transaction.onerror = () => {
      database.close();
      reject(transaction.error ?? new Error("Couldn't read background media."));
    };
    transaction.onabort = () => {
      database.close();
      reject(transaction.error ?? new Error("Background media read was interrupted."));
    };
  });
}

export async function removeAppearanceMedia(key) {
  assertMediaKey(key);
  const database = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, "readwrite");
    transaction.objectStore(STORE_NAME).delete(key);
    transaction.oncomplete = () => {
      database.close();
      resolve();
    };
    transaction.onerror = () => {
      database.close();
      reject(transaction.error ?? new Error("Couldn't remove background media."));
    };
    transaction.onabort = () => {
      database.close();
      reject(transaction.error ?? new Error("Background media removal was interrupted."));
    };
  });
}

export async function applyDesktopBackground(ownerDocument, preferences) {
  const generation = nextGeneration(ownerDocument, "desktop");
  const legacyImage = /^data:image\/(?:png|jpeg|webp);base64,/.test(preferences.customWallpaper);
  const mediaType = preferences.wallpaper === "custom" ? preferences.customWallpaperType : "";
  if (!["image", "video"].includes(mediaType) || (mediaType === "image" && legacyImage)) {
    removeLayer(ownerDocument.querySelector(".cas-background-media"));
    return;
  }

  const blob = await readAppearanceMedia("desktop");
  if (generation !== currentGeneration(ownerDocument, "desktop")) return;
  if (!blob) throw new Error("The saved desktop background could not be found.");
  const layer = getOrCreateLayer(ownerDocument, "cas-background-media");
  renderMedia(layer, blob, mediaType);
}

export async function applyLockScreenBackground(overlay, preferences) {
  const ownerDocument = overlay.ownerDocument;
  const legacyImage = /^data:image\/(?:png|jpeg|webp);base64,/.test(preferences.customWallpaper);
  let key = "";
  let mediaType = "";

  if (preferences.lockScreenBackground === "custom") {
    key = "lockscreen";
    mediaType = preferences.lockScreenMediaType;
  } else if (preferences.wallpaper === "custom") {
    key = "desktop";
    mediaType = preferences.customWallpaperType;
    if (!mediaType && legacyImage) return;
  }

  if (!["image", "video"].includes(mediaType)) return;
  if (mediaType === "image" && key === "desktop" && legacyImage) return;
  const blob = await readAppearanceMedia(key);
  if (!overlay.isConnected) return;
  if (!blob) throw new Error("The saved lock screen background could not be found.");
  const layer = getOrCreateLayer(ownerDocument, "cas-lock-screen__media", overlay);
  renderMedia(layer, blob, mediaType);
}

function nextGeneration(ownerDocument, key) {
  let state = generations.get(ownerDocument);
  if (!state) {
    state = new Map();
    generations.set(ownerDocument, state);
  }
  const generation = (state.get(key) ?? 0) + 1;
  state.set(key, generation);
  return generation;
}

function currentGeneration(ownerDocument, key) {
  return generations.get(ownerDocument)?.get(key) ?? 0;
}

function getOrCreateLayer(ownerDocument, className, parent = ownerDocument.body) {
  let layer = parent.querySelector(`:scope > .${className}`);
  if (layer) return layer;
  layer = ownerDocument.createElement("div");
  layer.className = className;
  layer.setAttribute("aria-hidden", "true");
  if (parent === ownerDocument.body) {
    const root = ownerDocument.getElementById("root");
    ownerDocument.body.insertBefore(layer, root ?? ownerDocument.body.firstChild);
  } else {
    parent.prepend(layer);
  }
  return layer;
}

function renderMedia(layer, blob, mediaType) {
  removeMediaSource(layer);
  const url = URL.createObjectURL(blob);
  const media = layer.ownerDocument.createElement(mediaType === "video" ? "video" : "img");
  media.className = "cas-background-media__asset";
  if (mediaType === "video") {
    media.autoplay = true;
    media.loop = true;
    media.muted = true;
    media.playsInline = true;
    media.preload = "metadata";
    media.src = url;
    media.play().catch((error) => console.warn("[CAS] background video couldn't start:", error));
  } else {
    media.alt = "";
    media.src = url;
  }
  layer.append(media);
  layer.dataset.mediaUrl = url;
}

function removeLayer(layer) {
  if (!layer) return;
  removeMediaSource(layer);
  layer.remove();
}

function removeMediaSource(layer) {
  if (layer.dataset.mediaUrl) URL.revokeObjectURL(layer.dataset.mediaUrl);
  delete layer.dataset.mediaUrl;
  layer.replaceChildren();
}
