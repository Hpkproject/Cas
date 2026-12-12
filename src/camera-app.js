import { fs } from "./fs-manager.js";

const CAMERA_ICON = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7.5h3l1.5-2h7L17 7.5h3A1.5 1.5 0 0 1 21.5 9v9a1.5 1.5 0 0 1-1.5 1.5H4A1.5 1.5 0 0 1 2.5 18V9A1.5 1.5 0 0 1 4 7.5Z"/><circle cx="12" cy="13" r="3.5"/></svg>`;

export async function mountCameraApp(root, { onBack } = {}) {
  let stream = null;
  let disposed = false;
  root.innerHTML = `
    <main class="cas-camera">
      <header class="cas-camera__topbar">
        <div class="cas-camera__brand">${CAMERA_ICON}<span>Camera</span></div>
        <div class="cas-camera__topbar-center"><i></i><i></i><i></i></div>
        <button class="cas-camera__close" type="button" aria-label="Close Camera" title="Close Camera">×</button>
      </header>
      <section class="cas-camera__workspace">
        <div class="cas-camera__intro">
          <div><p class="cas-camera__eyebrow">CAPTURE</p><h1>Your camera</h1></div>
          <p class="cas-camera__save-location">Saved to <strong>CAS / userspace / photos</strong></p>
        </div>
        <div class="cas-camera__viewfinder">
          <video autoplay playsinline muted></video>
          <div class="cas-camera__placeholder">
            <span class="cas-camera__placeholder-icon">${CAMERA_ICON}</span>
            <strong>Ready when you are</strong>
            <span>Start the camera to see the live preview.</span>
          </div>
          <span class="cas-camera__viewfinder-label">LIVE PREVIEW</span>
          <span class="cas-camera__viewfinder-corner cas-camera__viewfinder-corner--tl"></span>
          <span class="cas-camera__viewfinder-corner cas-camera__viewfinder-corner--tr"></span>
          <span class="cas-camera__viewfinder-corner cas-camera__viewfinder-corner--bl"></span>
          <span class="cas-camera__viewfinder-corner cas-camera__viewfinder-corner--br"></span>
        </div>
        <div class="cas-camera__controls">
          <button class="cas-camera__start" type="button">Start camera</button>
          <button class="cas-camera__shutter" type="button" aria-label="Take photo" disabled><span></span></button>
          <span class="cas-camera__format">JPEG · saved on this device</span>
        </div>
        <p class="cas-camera__status" role="status">Camera access is requested only when you start the camera.</p>
        <div class="cas-camera__recent">
          <div class="cas-camera__recent-heading"><h2>Recent photos</h2><span>CAS / userspace / photos</span></div>
          <div class="cas-camera__recent-list"></div>
        </div>
      </section>
      <canvas hidden></canvas>
    </main>
  `;
  const video = root.querySelector("video");
  const viewfinder = root.querySelector(".cas-camera__viewfinder");
  const status = root.querySelector(".cas-camera__status");
  const startButton = root.querySelector(".cas-camera__start");
  const shutterButton = root.querySelector(".cas-camera__shutter");
  const recentList = root.querySelector(".cas-camera__recent-list");
  const observer = new MutationObserver(() => {
    if (!root.contains(video)) {
      disposed = true;
      stopCamera();
      observer.disconnect();
    }
  });
  observer.observe(root, { childList: true });

  root.querySelector(".cas-camera__close").addEventListener("click", closeCamera);
  startButton.addEventListener("click", startCamera);
  shutterButton.addEventListener("click", capturePhoto);
  await renderRecentPhotos();

  async function startCamera() {
    if (!navigator.mediaDevices?.getUserMedia) {
      status.textContent = "Camera access is unavailable. Use a secure (HTTPS) page in a supported browser.";
      return;
    }
    startButton.disabled = true;
    startButton.textContent = "Opening camera…";
    status.textContent = "Waiting for camera permission…";
    try {
      const cameraStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
      if (disposed) {
        cameraStream.getTracks().forEach((track) => track.stop());
        return;
      }
      stream = cameraStream;
      video.srcObject = stream;
      await video.play();
      viewfinder.classList.add("is-live");
      shutterButton.disabled = false;
      startButton.textContent = "Camera on";
      status.textContent = "Live preview is ready. Your camera is not recorded unless you take a photo.";
    } catch (error) {
      console.error("[CAS Camera] couldn't start the camera:", error);
      status.textContent = `Couldn't start the camera: ${error.message}`;
      startButton.textContent = "Try again";
      startButton.disabled = false;
    }
  }

  async function capturePhoto() {
    if (!video.videoWidth || !video.videoHeight || !stream) {
      status.textContent = "Wait for the camera preview before taking a photo.";
      return;
    }
    shutterButton.disabled = true;
    try {
      const canvas = root.querySelector("canvas");
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      const context = canvas.getContext("2d");
      if (!context) throw new Error("The browser couldn't prepare the photo.");
      context.drawImage(video, 0, 0);
      const photo = await new Promise((resolve, reject) => {
        canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error("Photo capture failed.")), "image/jpeg", 0.92);
      });
      const filename = `photo-${new Date().toISOString().replace(/[:.]/g, "-")}.jpg`;
      await fs.writeFile(["CAS", "userspace", "photos", filename], photo);
      status.textContent = `Photo saved to CAS/userspace/photos/${filename}`;
      await renderRecentPhotos();
    } catch (error) {
      console.error("[CAS Camera] couldn't save photo:", error);
      status.textContent = `Couldn't save the photo: ${error.message}`;
    } finally {
      shutterButton.disabled = !stream;
    }
  }

  async function renderRecentPhotos() {
    try {
      const entries = await fs.listDirectory(["CAS", "userspace", "photos"]);
      if (disposed) return;
      const photos = entries
        .filter((entry) => entry.kind === "file" && /\.(jpe?g|png|webp)$/i.test(entry.name))
        .slice(0, 6);
      recentList.replaceChildren();
      if (!photos.length) {
        recentList.textContent = "Your photos will appear here.";
        return;
      }
      photos.forEach((photo) => {
        const item = root.ownerDocument.createElement("span");
        item.className = "cas-camera__recent-item";
        item.textContent = photo.name;
        recentList.append(item);
      });
    } catch (error) {
      console.error("[CAS Camera] couldn't load recent photos:", error);
      recentList.textContent = "Couldn't load recent photos.";
    }
  }

  function closeCamera() {
    disposed = true;
    stopCamera();
    observer.disconnect();
    onBack?.();
  }

  function stopCamera() {
    stream?.getTracks().forEach((track) => track.stop());
    stream = null;
  }
}
