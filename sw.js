/* Preview-page asset service worker.
 *
 * The page renders the episode composition live; its frame JPGs,
 * stills, audio and font live under this scope. Without this worker
 * the browser fetched them on demand during playback and stalled
 * at not-yet-loaded ranges on a cold cache. The page asks this
 * worker to preload everything (asset-manifest.json) into Cache
 * Storage first; afterwards this worker serves those paths
 * cache-first, so playback never waits on the network.
 *
 * Cache Storage is used instead of relying on the plain HTTP
 * cache: HTTP cache entries get evicted under size pressure
 * (verified during the v8 work: ~50 MB of fetch() preloads were
 * partly evicted and <img> requests missed). Cache Storage has
 * its own, much larger quota and only this worker evicts it.
 *
 * The cache name embeds the manifest's content version, so a new
 * deploy (any asset change) preloads into a fresh cache and old
 * caches are deleted on activate.
 */

let assetCacheName = null;
let manifestPromise = null;

const loadManifest = () => {
  if (!manifestPromise) {
    manifestPromise = fetch(new URL("asset-manifest.json", self.registration.scope), {
      cache: "no-cache",
    }).then((r) => {
      if (!r.ok) throw new Error(`manifest HTTP ${r.status}`);
      return r.json();
    });
  }
  return manifestPromise;
};

const cacheNameFor = (version) => `pv-assets-${version}`;

self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      try {
        const m = await loadManifest();
        assetCacheName = cacheNameFor(m.version);
      } catch {
        /* manifest unreachable: fetch handler falls back to network */
      }
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((k) => k.startsWith("pv-assets-") && k !== assetCacheName)
          .map((k) => caches.delete(k))
      );
      await self.clients.claim();
    })()
  );
});

const postTo = (client, msg) => {
  try {
    client.postMessage(msg);
  } catch {
    /* client gone */
  }
};

const runPreload = async (client) => {
  const m = await loadManifest();
  const name = cacheNameFor(m.version);
  assetCacheName = name;
  const cache = await caches.open(name);
  const totalFiles = m.files.length;
  const totalBytes = m.files.reduce((s, f) => s + f.b, 0);
  // Already fully cached (repeat visit of the same version)?
  const existing = await cache.keys();
  if (existing.length >= totalFiles) {
    postTo(client, {
      type: "preload-progress",
      doneFiles: totalFiles,
      doneBytes: totalBytes,
      totalFiles,
      totalBytes,
      failed: 0,
    });
    postTo(client, { type: "preload-done", failed: 0, cached: true });
    return;
  }
  let next = 0;
  let doneFiles = 0;
  let doneBytes = 0;
  let failed = 0;
  const scope = self.registration.scope;
  const worker = async () => {
    while (next < m.files.length) {
      const f = m.files[next++];
      const url = new URL(f.p, scope).toString();
      try {
        const hit = await cache.match(url);
        if (!hit) {
          const res = await fetch(url, { cache: "no-cache" });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          await cache.put(url, res.clone());
        }
      } catch {
        failed++;
      }
      doneFiles++;
      doneBytes += f.b;
      postTo(client, {
        type: "preload-progress",
        doneFiles,
        doneBytes,
        totalFiles,
        totalBytes,
        failed,
      });
    }
  };
  await Promise.all(Array.from({ length: 6 }, () => worker()));
  postTo(client, { type: "preload-done", failed, cached: false });
};

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "preload") {
    event.waitUntil(
      runPreload(event.source).catch((e) => {
        postTo(event.source, {
          type: "preload-done",
          failed: -1,
          error: String(e),
        });
      })
    );
  }
});

const ASSET_PATH = /\/(ep5-assets|audio|fonts)\//;

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (!ASSET_PATH.test(url.pathname)) return;
  event.respondWith(
    (async () => {
      const name =
        assetCacheName ??
        (await caches.keys()).find((k) => k.startsWith("pv-assets-"));
      if (name) {
        const cache = await caches.open(name);
        const hit = await cache.match(req.url);
        if (hit) {
          // Media elements (the final-mix <audio>) issue Range
          // requests; answering them with a plain 200 makes the
          // media non-seekable in Chrome (Remotion flags this and
          // audio sync after a seek breaks). Serve proper 206
          // slices from the cached full response instead.
          const range = req.headers.get("range");
          if (range) {
            const blob = await hit.blob();
            const m = /bytes=(\d+)-(\d*)/.exec(range);
            if (m) {
              const start = Number(m[1]);
              const end = m[2] ? Math.min(Number(m[2]), blob.size - 1) : blob.size - 1;
              if (start < blob.size && end >= start) {
                const slice = blob.slice(start, end + 1);
                return new Response(slice, {
                  status: 206,
                  headers: {
                    "Content-Range": `bytes ${start}-${end}/${blob.size}`,
                    "Accept-Ranges": "bytes",
                    "Content-Type":
                      hit.headers.get("Content-Type") ?? "application/octet-stream",
                    "Content-Length": String(slice.size),
                  },
                });
              }
            }
          }
          return hit;
        }
      }
      return fetch(req);
    })()
  );
});
