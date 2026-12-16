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
 *
 * 2026-12-16 fix (episode 6 v2: "audio keeps dropping out, a
 * reload fixes it"): this worker file is byte-identical across
 * deploys, so the browser does not replace it when a new version
 * is published, and one worker instance can outlive a deploy.
 * Three defects let it serve the PREVIOUS version's assets then:
 *  (1) the manifest was memoized for the worker's whole lifetime,
 *      so a post-deploy preload kept using the old version's
 *      cache — including the old audio at the same URL (the mix
 *      file name is stable across versions);
 *  (2) after a worker restart, the fetch handler fell back to the
 *      first (oldest) pv-assets-* cache it found, not the current
 *      version's;
 *  (3) stale caches were deleted only on activate, which never
 *      re-runs for a byte-identical worker, so they accumulated.
 * A media element served two different files at one URL (different
 * lengths across range responses) errors out and stays silent
 * until a reload re-pins the right cache. Fixes: the preload path
 * always re-reads the manifest and deletes other versions'
 * caches; the fetch handler resolves the current version's cache
 * from the manifest and otherwise goes to the network, never to
 * an unknown-version cache. Suffix ranges (bytes=-N, used by
 * media elements to probe the tail where the moov atom sits) are
 * answered with proper 206 slices as well.
 */

let assetCacheName = null;
let manifestPromise = null;

const fetchManifest = () =>
  fetch(new URL("asset-manifest.json", self.registration.scope), {
    cache: "no-cache",
  }).then((r) => {
    if (!r.ok) throw new Error(`manifest HTTP ${r.status}`);
    return r.json();
  });

// Memoized per worker lifetime. Safe for the activate / fetch
// paths (a fresh worker instance re-fetches), but the preload
// path must NOT use it: a worker can outlive a deploy, and the
// memo would pin it to the previous version's manifest.
const loadManifest = () => {
  if (!manifestPromise) {
    manifestPromise = fetchManifest();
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
  // Always re-read the manifest here (never the memoized copy):
  // this runs on every page load, which is exactly when a new
  // deploy must be discovered even if this worker instance has
  // been alive since the previous version.
  const m = await fetchManifest();
  manifestPromise = Promise.resolve(m);
  const name = cacheNameFor(m.version);
  assetCacheName = name;
  const cache = await caches.open(name);
  // Drop other versions' caches on every load. The activate
  // handler does the same, but for a byte-identical worker it
  // may never run again, and stale caches are what the fetch
  // handler must never be able to serve from.
  const stale = await caches.keys();
  await Promise.all(
    stale
      .filter((k) => k.startsWith("pv-assets-") && k !== name)
      .map((k) => caches.delete(k))
  );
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
      // Resolve the CURRENT version's cache. Never fall back to
      // an arbitrary pv-assets-* cache: after a worker restart
      // the oldest surviving cache can hold a previous version's
      // file at the same URL (the audio name is stable across
      // versions), and a media element served two different
      // resources at one URL errors out and stays silent.
      let name = assetCacheName;
      if (!name) {
        try {
          const m = await loadManifest();
          name = cacheNameFor(m.version);
          assetCacheName = name;
        } catch {
          /* manifest unreachable: fall through to the network */
        }
      }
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
            const m = /bytes=(\d*)-(\d*)/.exec(range);
            if (m && (m[1] !== "" || m[2] !== "")) {
              let start;
              let end;
              if (m[1] === "") {
                // Suffix range: the last N bytes. Media elements
                // probe the tail this way (the mix's moov atom is
                // at the end of the file); answering a Range
                // request with a plain 200 here can wedge the
                // element's loader.
                const n = Number(m[2]);
                start = Math.max(0, blob.size - n);
                end = blob.size - 1;
              } else {
                start = Number(m[1]);
                end = m[2]
                  ? Math.min(Number(m[2]), blob.size - 1)
                  : blob.size - 1;
              }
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
