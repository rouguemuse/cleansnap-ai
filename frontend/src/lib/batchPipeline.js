/**
 * CleanSnap Studio — Bounded Batch Processing Pipeline & Memory Hygiene Manager
 *
 * Prevents browser / Windows WebView2 freezes and OOM crashes on large batches (40–200+ images):
 * - Bounded concurrency queue with cancellation & per-item error isolation.
 * - Explicit HTMLCanvasElement backing-store disposal (width = 0; height = 0).
 * - LRU Engine Cache keeping at most `maxCachedEngines` heavy pixel caches in RAM at once.
 * - Compact Blob/Object URL management & safe URL revocation.
 * - Throttled progress reporting to prevent React state-update storms.
 */

export const BATCH_PIPELINE_CONFIG = {
  thumbnailConcurrency: 2,
  inferenceConcurrency: 1,
  maxCachedEngines: 2,
  maxWorkingDimension: 2048,
  thumbnailMaxDim: 320,
  thumbnailBatchFlushSize: 6,
  progressThrottleMs: 120
};

/**
 * Immediately releases an HTMLCanvasElement's GPU/RAM backing store.
 */
export function releaseCanvas(canvas) {
  if (!canvas) return;
  try {
    canvas.width = 0;
    canvas.height = 0;
  } catch {
    // ignore
  }
}

/**
 * Safely revokes a blob: object URL.
 */
export function revokeObjectUrlSafe(url) {
  if (typeof url === 'string' && url.startsWith('blob:') && typeof URL !== 'undefined') {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // ignore
    }
  }
}

/**
 * Disposes all heavy buffers, canvases, and transient blob URLs inside an engineCache.
 */
export function disposeEngineCache(cache) {
  if (!cache || typeof cache !== 'object') return;
  if (cache.subjectCanvas) {
    releaseCanvas(cache.subjectCanvas);
    cache.subjectCanvas = null;
  }
  if (cache.alignedBeforeUrl) {
    revokeObjectUrlSafe(cache.alignedBeforeUrl);
    cache.alignedBeforeUrl = null;
  }
  cache.origImg = null;
  cache.origRgba = null;
  cache.autoAlphaMask = null;
  cache.userAlphaMask = null;
}

/**
 * Creates a bounded LRU cache for heavy per-job `_engineCache` instances.
 * When capacity is exceeded, the least-recently-used non-pinned entry is evicted
 * and its canvases / typed arrays are immediately released.
 */
export function createEngineLruCache(maxEntries = BATCH_PIPELINE_CONFIG.maxCachedEngines) {
  const limit = Math.max(1, Number(maxEntries) || 2);
  const map = new Map();
  let pinnedKey = null;

  function evictIfNeeded() {
    while (map.size > limit) {
      let victimKey = null;
      for (const key of map.keys()) {
        if (key !== pinnedKey) {
          victimKey = key;
          break;
        }
      }
      if (victimKey === null) break;
      const victim = map.get(victimKey);
      map.delete(victimKey);
      disposeEngineCache(victim);
    }
  }

  return {
    get(key) {
      if (!map.has(key)) return null;
      const val = map.get(key);
      // Refresh LRU recency
      map.delete(key);
      map.set(key, val);
      return val;
    },
    set(key, engineCache) {
      if (map.has(key)) {
        const existing = map.get(key);
        if (existing !== engineCache) {
          disposeEngineCache(existing);
        }
        map.delete(key);
      }
      map.set(key, engineCache);
      evictIfNeeded();
      return engineCache;
    },
    pin(key) {
      pinnedKey = key;
      if (map.has(key)) {
        const val = map.get(key);
        map.delete(key);
        map.set(key, val);
      }
    },
    delete(key) {
      if (!map.has(key)) return;
      const val = map.get(key);
      map.delete(key);
      disposeEngineCache(val);
      if (pinnedKey === key) pinnedKey = null;
    },
    clear() {
      for (const val of map.values()) {
        disposeEngineCache(val);
      }
      map.clear();
      pinnedKey = null;
    },
    size() {
      return map.size;
    },
    keys() {
      return Array.from(map.keys());
    }
  };
}

/**
 * Runs an async worker over `items` with strictly bounded concurrency,
 * cancellation support, and per-item error isolation.
 */
export async function runBoundedQueue(
  items,
  workerFn,
  { concurrency = 1, shouldCancel = () => false, onItemError = null } = {}
) {
  const list = Array.isArray(items) ? items : [];
  const limit = Math.max(1, Math.min(Number(concurrency) || 1, list.length || 1));
  const results = new Array(list.length);
  let cursor = 0;

  async function worker() {
    while (true) {
      if (shouldCancel()) return;
      const idx = cursor++;
      if (idx >= list.length) return;
      try {
        results[idx] = await workerFn(list[idx], idx);
      } catch (err) {
        if (typeof onItemError === 'function') {
          onItemError(err, list[idx], idx);
        }
        results[idx] = { error: err };
      }
    }
  }

  const workers = [];
  for (let w = 0; w < limit; w++) {
    workers.push(worker());
  }
  await Promise.all(workers);
  return results;
}

/**
 * Throttles frequent progress status callbacks so React does not re-render
 * on every sub-step during large batch processing.
 */
export function createThrottledCallback(fn, minIntervalMs = BATCH_PIPELINE_CONFIG.progressThrottleMs) {
  let lastCall = 0;
  let pendingArg = null;
  let timer = null;

  const invoke = (arg) => {
    lastCall = Date.now();
    fn(arg);
  };

  const wrapped = (arg, force = false) => {
    const now = Date.now();
    if (force || now - lastCall >= minIntervalMs) {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      pendingArg = null;
      invoke(arg);
      return;
    }
    pendingArg = arg;
    if (!timer) {
      timer = setTimeout(() => {
        timer = null;
        if (pendingArg !== null) {
          const val = pendingArg;
          pendingArg = null;
          invoke(val);
        }
      }, minIntervalMs - (now - lastCall));
    }
  };

  wrapped.cancel = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    pendingArg = null;
  };

  return wrapped;
}

/**
 * Converts an HTMLCanvasElement to a compact Blob URL asynchronously (non-blocking vs toDataURL).
 */
export async function canvasToBlobUrl(canvas, mimeType = 'image/jpeg', quality = 0.88) {
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, mimeType, quality));
  if (!blob) return canvas.toDataURL(mimeType, quality);
  return URL.createObjectURL(blob);
}

/**
 * Encodes an 8-bit alpha mask (Uint8ClampedArray of length w*h) into a compact PNG Blob
 * so completed batch jobs don't retain multi-megabyte raw typed arrays in JS heap.
 */
export async function encodeAlphaMaskToBlob(alphaMask, w, h) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  try {
    const ctx = c.getContext('2d');
    const imgData = ctx.createImageData(w, h);
    const d = imgData.data;
    for (let i = 0; i < w * h; i++) {
      const a = alphaMask[i];
      const p = i * 4;
      d[p] = a;
      d[p + 1] = a;
      d[p + 2] = a;
      d[p + 3] = 255;
    }
    ctx.putImageData(imgData, 0, 0);
    return await new Promise((resolve) => c.toBlob(resolve, 'image/png'));
  } finally {
    releaseCanvas(c);
  }
}

/**
 * Decodes a compact PNG alpha mask Blob back into a Uint8ClampedArray(w * h).
 */
export async function decodeAlphaMaskFromBlob(blob, w, h) {
  const url = URL.createObjectURL(blob);
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Failed to decode alpha mask blob'));
      el.src = url;
    });
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0, w, h);
    const d = ctx.getImageData(0, 0, w, h).data;
    const mask = new Uint8ClampedArray(w * h);
    for (let i = 0; i < w * h; i++) {
      mask[i] = d[i * 4];
    }
    return mask;
  } finally {
    URL.revokeObjectURL(url);
    releaseCanvas(c);
  }
}
