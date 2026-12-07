/**
 * What this deployment says about itself.
 *
 * Whether the app requires sign-in is the server's answer (`GET /api/config`),
 * never a guess from the API URL the build happened to embed: a hosted build
 * missing one Vite variable must not quietly serve practice data without a
 * session. The boot code awaits `loadServerConfig()` before mounting the app.
 */

import { apiBaseUrl, hostedBaseUrl, isTauriShell } from "./api-base";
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
 * True when this app owns a local store that the sync engine can sync to the
 * account's cloud database.
 *
 * A Tauri install always does: it works in its bundled database (paired with a
 * hosted practice or standalone) and syncs in the background. A browser on a
 * hosted deployment does not — every record already lives in the server's
 * database for the signed-in clinic, and all reads/writes go through `api()`
 * with the session token.
 */
export function deviceSyncEnabled(): boolean {
  // A Tauri shell always has its own database, even when it is paired with the
  // hosted practice — that is what makes the app usable offline. A browser on a
  // hosted deployment keeps everything in the server database instead.
  return isTauriShell() || !authRequired();
}

async function fetchConfig(base: string): Promise<{
  body: Partial<ServerConfig> | null;
  reachable: boolean;
}> {
  const controller = new AbortController();
  // AbortSignal.timeout is not in every desktop webview yet.
  const timer = setTimeout(() => controller.abort(), 6000);
  try {
    const res = await fetch(base ? `${base}/api/config` : "/api/config", {
      cache: "no-store",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    return {
      body: res.ok ? ((await res.json()) as Partial<ServerConfig>) : null,
      reachable: res.ok,
    };
  } catch {
    return { body: null, reachable: false };
  } finally {
    clearTimeout(timer);
  }
}

function signInFrom(body: Partial<ServerConfig> | null): ServerConfig["signIn"] {
  return body?.signIn?.url && body.signIn.anonKey
    ? { url: body.signIn.url, anonKey: body.signIn.anonKey }
    : null;
}

/** Fetch the deployment config once, before the app mounts. */
export async function loadServerConfig(): Promise<ServerConfig> {
  const local = await fetchConfig(apiBaseUrl());
  const signIn = signInFrom(local.body);

  if (isTauriShell()) {
    // Offline-first: the bundled backend answers for practice data, so this
    // shell never gates the app behind a session. The paired hosted practice
    // (when there is one) still supplies the sign-in provider, because its
    // account is what the sync engine authorises with.
    config = { authRequired: false, signIn, reachable: local.reachable };
    const hosted = hostedBaseUrl();
    if (hosted) {
      const remote = await fetchConfig(hosted);
      const remoteSignIn = signInFrom(remote.body);
      if (remoteSignIn) config.signIn = remoteSignIn;
    }
  } else {
    // A malformed answer must not open the app: only an explicit false does.
    config = {
      authRequired: local.body?.authRequired !== false,
      signIn,
      reachable: local.reachable,
    };
  }

  if (config.signIn) configureCloud(config.signIn);
  return config;
}
