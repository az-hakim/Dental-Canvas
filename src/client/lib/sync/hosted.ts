/**
 * Hosted-practice implementation of the cloud half of sync.
 *
 * A desktop install paired with a hosted deployment keeps working in its own
 * database. This adapter exchanges changes with that deployment's practice
 * database (the same one the web app reads), so both see the same patients,
 * appointments and records, and the app stays usable offline.
 *
 * Auth is the signed-in Supabase session: every request carries its access
 * token, and the server scopes the data to that clinic (see
 * src/server/tenant/middleware.ts). No other credential is involved.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import type { CloudRow, CloudSyncAdapter, SyncCursor } from "./types";

interface HostedSyncOptions {
  /** Origin of the paired deployment, e.g. https://clinic.example */
  baseUrl: string;
  client: SupabaseClient;
  userId: string;
}

async function request<T>(
  opts: HostedSyncOptions,
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set("Accept", "application/json");
  const { data } = await opts.client.auth.getSession();
  const token = data.session?.access_token;
  if (token) headers.set("Authorization", `Bearer ${token}`);

  const res = await fetch(`${opts.baseUrl}${path}`, { ...init, headers });
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    /* empty body */
  }
  if (!res.ok) {
    const payload = body as { error?: string } | null;
    throw new Error(payload?.error || `${res.status} ${res.statusText}`);
  }
  return body as T;
}

function jsonInit(method: string, body: unknown): RequestInit {
  return {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

/**
 * Delete the practice's records from the hosted database (Settings → Account
 * → delete). The desktop copy is removed separately by the caller.
 */
export async function wipeHostedPractice(
  opts: Pick<HostedSyncOptions, "baseUrl" | "client">,
): Promise<void> {
  await request(opts as HostedSyncOptions, "/api/practice/wipe", jsonInit("POST", { confirm: "DELETE" }));
}

export function createHostedSyncAdapter(opts: HostedSyncOptions): CloudSyncAdapter {
  return {
    userId: opts.userId,

    async isAccountInitialized() {
      const state = await request<{ initialized?: boolean }>(opts, "/api/device-sync/state");
      return state.initialized === true;
    },

    // The practice is "initialized" as soon as rows exist on the server, which
    // the first snapshot upload guarantees. Nothing else to record.
    async markAccountInitialized() {},

    async pushUpserts(entity, rows) {
      if (rows.length === 0) return [];
      const result = await request<{ echo?: CloudRow[] }>(
        opts,
        "/api/device-sync/apply",
        jsonInit("POST", {
          changes: rows.map((row) => ({ entity, op: "upsert", row })),
        }),
      );
      return result.echo ?? [];
    },

    async softDelete(entity, syncIds) {
      if (syncIds.length === 0) return [];
      const echo: CloudRow[] = [];
      // The server deletes in bounded batches; keep the request under the
      // route's 1000-change limit.
      for (let i = 0; i < syncIds.length; i += 500) {
        const part = syncIds.slice(i, i + 500);
        await request(opts, "/api/device-sync/apply", jsonInit("POST", {
          changes: part.map((sync_id) => ({
            entity,
            op: "delete",
            row: { sync_id },
          })),
        }));
        echo.push(
          ...part.map((sync_id) => ({
            sync_id,
            updated_at: new Date().toISOString(),
            deleted_at: new Date().toISOString(),
          })),
        );
      }
      return echo;
    },

    async pull(entity, cursor: SyncCursor | null, limit = 500) {
      const query = new URLSearchParams({ entity, limit: String(limit) });
      if (cursor) {
        query.set("cursor_updated_at", cursor.updated_at);
        if (cursor.sync_id) query.set("cursor_sync_id", cursor.sync_id);
      }
      const page = await request<{ rows?: CloudRow[] }>(
        opts,
        `/api/device-sync/changes?${query.toString()}`,
      );
      return page.rows ?? [];
    },

    async remoteTimestamps(entity, syncIds) {
      if (syncIds.length === 0) return [];
      const out: { sync_id: string; updated_at: string; deleted_at: string | null }[] = [];
      for (let i = 0; i < syncIds.length; i += 200) {
        const part = syncIds.slice(i, i + 200);
        const page = await request<{
          rows?: { sync_id: string; updated_at: string; deleted_at: string | null }[];
        }>(
          opts,
          `/api/device-sync/timestamps?entity=${encodeURIComponent(entity)}&sync_ids=${encodeURIComponent(part.join(","))}`,
        );
        out.push(...(page.rows ?? []));
      }
      return out;
    },

    // The practice server has no realtime channel for devices; the engine's
    // periodic pull (plus the online event and local writes) covers it.
    subscribe() {
      return () => undefined;
    },
  };
}
