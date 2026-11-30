/* Recovery for lazy chunks (the PDF builder lives in its own chunk).

   A page opened before a deploy, or an offline device with a damaged service
   worker cache, can fail a dynamic import. The manual workaround is “close and
   reopen the app”, which loses the current PDF attempt. This helper does the
   safe version of that once: flush the autosave, drop stale service-worker
   caches, then reload. If the reload already happened and the import still
   fails, it throws a plain-language error instead of reloading in a loop. */

const RELOAD_AT_KEY = "pavecon-chunk-reload-at";
const RELOAD_COOLDOWN_MS = 30_000;

export function isChunkLoadError(err: unknown): boolean {
  const message =
    err instanceof Error ? err.message : typeof err === "string" ? err : "";
  return /failed to fetch dynamically imported module|error loading dynamically imported module|importing a module script failed/i.test(
    message
  );
}

function lastReloadAt(): number {
  try {
    return Number(sessionStorage.getItem(RELOAD_AT_KEY) ?? 0) || 0;
  } catch {
    return 0;
  }
}

/**
 * Run a dynamic import. On a stale-chunk error (online only) it clears the
 * page's service worker + caches and reloads once; the caller's pending work
 * is flushed first. Throws an actionable message when recovery cannot run.
 */
export async function importWithRecovery<T>(
  load: () => Promise<T>,
  beforeReload?: () => Promise<unknown> | unknown
): Promise<T> {
  try {
    const mod = await load();
    try {
      sessionStorage.removeItem(RELOAD_AT_KEY);
    } catch {
      /* private mode */
    }
    return mod;
  } catch (err) {
    if (!isChunkLoadError(err)) throw err;

    if (!navigator.onLine) {
      throw new Error(
        "You're offline. Your report is saved — reconnect, then tap Create PDF again."
      );
    }

    if (Date.now() - lastReloadAt() < RELOAD_COOLDOWN_MS) {
      throw new Error(
        "The PDF builder is still loading an old copy. Close the app completely, reopen it, then try again."
      );
    }

    try {
      await beforeReload?.();
    } catch {
      /* best effort; the report is also saved by the autosave timer */
    }

    try {
      const registrations = await navigator.serviceWorker?.getRegistrations?.();
      await Promise.all((registrations ?? []).map((r) => r.unregister()));
      if (typeof caches !== "undefined") {
        const keys = await caches.keys();
        await Promise.all(keys.map((key) => caches.delete(key)));
      }
    } catch {
      /* best effort: a reload below still re-fetches from the network */
    }

    try {
      sessionStorage.setItem(RELOAD_AT_KEY, String(Date.now()));
    } catch {
      /* private mode */
    }

    location.reload();
    // Reload tears the page down; never resolve so callers cannot update state.
    return await new Promise<T>(() => {});
  }
}
