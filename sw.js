/* eslint-disable no-restricted-globals */
const CACHE_NAME = "gc-ble-pwa-v12";
const ASSETS = [
  "./",
  "./index.html",
  "./styles.css",
  "./app.js",
  "./ble.js",
  "./ecu.js",
  "./faults.js",
  "./manifest.json",
  "./icons/icon-192.webp",
  "./icons/icon-512.png"
];

self.addEventListener("install", (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll(ASSETS);
    })
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    Promise.all([
      caches.keys().then((keys) => {
        return Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)));
      }),
      self.clients.claim()
    ])
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE_NAME);

      // For navigations, prefer the network so app updates propagate, but fall back to cached shell.
      if (request.mode === "navigate") {
        try {
          const response = await fetch(request);
          cache.put("./index.html", response.clone()).catch(() => {});
          return response;
        } catch {
          return (await cache.match("./index.html")) || new Response("Offline", { status: 503 });
        }
      }

      // For other same-origin requests, use stale-while-revalidate.
      const cached = await cache.match(request);
      const update = fetch(request)
        .then((response) => {
          if (response && response.ok) {
            cache.put(request, response.clone()).catch(() => {});
          }
          return response;
        })
        .catch(() => null);

      if (cached) {
        event.waitUntil(update);
        return cached;
      }

      const fresh = await update;
      return fresh || new Response("Offline", { status: 503 });
    })()
  );
});
