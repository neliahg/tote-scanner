// Minimal service worker: lets Android offer "Add to home screen".
// It caches nothing, so the app on the home screen is always the latest version.
// Scans that can't be sent are already kept by the app itself (localStorage).
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", e => {
  // Only page loads from this site; everything else (Google script, scanner library) goes untouched
  if (e.request.mode !== "navigate" || new URL(e.request.url).origin !== self.location.origin) return;
  e.respondWith(fetch(e.request));
});
