/**
 * What this deployment says about itself.
 *
 * Whether the app requires sign-in is the server's answer (`GET /api/config`),
 * never a guess from the API URL the build happened to embed: a hosted build
 * missing one Vite variable must not quietly serve practice data without a
 * session. The boot code awaits `loadServerConfig()` before mounting the app.
 */

import { apiBaseUrl } from "./api-base";
import { configureCloud } from "./supabase";

export interface ServerConfig {
  authRequired: boolean;
  signIn: { url: string; anonKey: string } | null;
  /**
   * Whether the deployment answered at all. A failed request also fails closed
   * (sign-in required, no provider), and the gate must say "try again" rather
   * than blame an administrator for variables that are in fact set.
   */
  reachable: boolean;
}

let config: ServerConfig | null = null;

/**
 * The config request failed. A remote API — or a page served over https, which
 * means a hosted deployment — is then assumed to require sign-in: fail closed,
 * and let the sign-in gate explain itself, rather than show the app first.
 * Desktop and local builds keep working exactly as before.
 */
function unreachable(): ServerConfig {
  const hosted =
    apiBaseUrl() !== "" ||
    (typeof window !== "undefined" && window.location.protocol === "https:");
  return { authRequired: hosted, signIn: null, reachable: false };
}

export function serverConfig(): ServerConfig {
  return config ?? unreachable();
}

/** True when the shell must show the sign-in gate. */
export function authRequired(): boolean {
  return serverConfig().authRequired;
}

/** False when boot could not reach the deployment (`GET /api/config` failed). */
export function configReachable(): boolean {
  return serverConfig().reachable;
}

/**
 * True when this app owns a local store that the device sync engine can sync
 * to the cloud.
 *
 * A hosted (multi-tenant) deployment keeps every record in the server's
 * database for the signed-in clinic, and all reads/writes already go through
 * `api()` with the session token. There is no device copy to sync, so the
 * engine must not start there: its only effect is polling the local
 * `/api/sync/*` routes, which the tenant middleware answers with 401.
 */
export function deviceSyncEnabled(): boolean {
  return !authRequired();
}

/** Fetch the deployment config once, before the app mounts. */
export async function loadServerConfig(): Promise<ServerConfig> {
  const base = apiBaseUrl();
  const controller = new AbortController();
  // AbortSignal.timeout is not in every desktop webview yet.
  const timer = setTimeout(() => controller.abort(), 6000);
  try {
    const res = await fetch(base ? `${base}/api/config` : "/api/config", {
      cache: "no-store",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    const body = res.ok ? ((await res.json()) as Partial<ServerConfig>) : null;
    const signIn =
      body?.signIn?.url && body.signIn.anonKey
        ? { url: body.signIn.url, anonKey: body.signIn.anonKey }
        : null;
    // A malformed answer must not open the app: only an explicit false does.
    config = { authRequired: body?.authRequired !== false, signIn, reachable: res.ok };
  } catch {
    config = unreachable();
  } finally {
    clearTimeout(timer);
  }
  if (config.signIn) configureCloud(config.signIn);
  return config;
}
