/**
 * Where the API lives.
 *
 * The desktop/Tauri build normally talks to its own offline backend on the
 * same origin. Pointed at a hosted deployment (`VITE_API_BASE_URL`, or the
 * runtime override saved from Settings → Account) the exact same client code
 * calls that API instead. Whether sign-in is required is decided by the server
 * (see ./server-config), not inferred from this URL.
 */

const STORAGE_KEY = "dental-canvas:api-base";

/**
 * The override saved on this computer, or null when there is none.
 *
 * An empty string is a real choice — "use this computer's own database" — and
 * is different from having saved nothing, which falls back to the URL baked in
 * at build time. The installers ship with that URL set (see
 * .github/workflows/build-packages.yml), so clearing the key would leave an
 * existing install pointed at the hosted practice anyway.
 */

/**
 * True inside a Tauri webview (desktop or mobile), where a backend is bundled
 * with the app. Such a shell always keeps practice data in that local database
 * and syncs with the hosted practice, so it never sends data calls to a remote
 * API.
 */
export function isTauriShell(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function env(name: string): string | undefined {
  const value = (import.meta as unknown as { env?: Record<string, string | undefined> }).env?.[name];
  return value?.trim() || undefined;
}

function normalize(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

/**
 * The server URL this build was compiled with (`VITE_API_BASE_URL`), or ""
 * when it has none. The installers are built pointed at the hosted practice,
 * so on a fresh install this is the hosted address the sign-in gate offers.
 */
export function buildTimeApiBaseUrl(): string {
  return normalize(env("VITE_API_BASE_URL") ?? "");
}

/**
 * The override saved on this computer, exactly as saved: a server URL, "" for
 * this computer's own database, or null when nothing has been chosen yet (so
 * the build-time URL applies). The sign-in gate uses the null case to know a
 * desktop install has not been through the first-run choice.
 */
export function savedApiBaseUrl(): string | null {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    return stored === null ? null : normalize(stored);
  } catch {
    /* private mode — behave as though nothing was saved */
    return null;
  }
}

/**
 * Where practice-data requests go.
 *
 * A Tauri install always answers from its own bundled database (see
 * offline/activate) so the clinic keeps working offline; the hosted practice
 * is reached by the sync engine (./sync/hosted) instead of by every request.
 * A browser talks to the deployment that served it, or to the saved server.
 */
export function apiBaseUrl(): string {
  if (isTauriShell()) return "";
  return savedApiBaseUrl() ?? buildTimeApiBaseUrl();
}

/**
 * The hosted practice this install is paired with, or "" when it has none.
 *
 * This is the address saved in Settings → Account → Server connection, else the
 * one the installer was built with. It supplies the sign-in provider and the
 * sync endpoint; it is never the data plane of a Tauri shell.
 */
export function hostedBaseUrl(): string {
  return savedApiBaseUrl() ?? buildTimeApiBaseUrl();
}

/**
 * Save the server this app talks to — `null` forgets the override (the build's
 * URL applies again), `""` means "this computer's own database". Needs a
 * reload.
 */
export function setApiBaseUrl(url: string | null): void {
  try {
    if (url === null) window.localStorage.removeItem(STORAGE_KEY);
    else window.localStorage.setItem(STORAGE_KEY, normalize(url));
  } catch {
    /* nothing to do — the build-time value still applies */
  }
}

