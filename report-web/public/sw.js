// オフライン用の裏方（Service Worker）。画面の部品を保存しておき、
// 通信できないときだけ保存分を返す。通信できる間は常に最新を使う。
// レポートのデータは app.mjs が別に保存するため、ここでは扱わない。
const CACHE = "report-shell";
const PAGE = "/index.html";
const ASSETS = [PAGE, "/app.mjs", "/render.mjs", "/realtime.mjs", "/custom.mjs", "/layout.mjs", "/scrub.mjs", "/trend.mjs", "/manifest.webmanifest", "/icon-192.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)));
  self.skipWaiting();
});

self.addEventListener("activate", (e) => {
  e.waitUntil(self.clients.claim());
});

async function networkFirst(request, key) {
  const cache = await caches.open(CACHE);
  try {
    const res = await fetch(request);
    // ログイン画面への転送やエラーは保存しない
    if (res.ok && !res.redirected && res.type === "basic") {
      await cache.put(key, res.clone());
    }
    return res;
  } catch (err) {
    const saved = await cache.match(key);
    if (saved) return saved;
    throw err;
  }
}

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== self.location.origin) return;
  if (["/", "/index.html", "/usage.html"].includes(url.pathname)) {
    e.respondWith(networkFirst(e.request, PAGE));
  } else if (ASSETS.includes(url.pathname)) {
    e.respondWith(networkFirst(e.request, url.pathname));
  }
});
