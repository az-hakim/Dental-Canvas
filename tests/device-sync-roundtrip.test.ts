import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createTestContext, freshApp, type TestContext } from "./helpers";
import { httpLocalSyncApi } from "../src/client/lib/sync/local-api";
import { createHostedSyncAdapter } from "../src/client/lib/sync/hosted";
import { createSyncEngine } from "../src/client/lib/sync/engine";

/**
 * The feature end to end, without a network: one database is the desktop
 * install (it runs the same Hono app locally), the other is the hosted
 * practice the web app reads. The sync engine is the real one; only `fetch`
 * is routed between the two, exactly as a paired install would be.
 *
 * The two workerd instances are created once for the file and cleared between
 * cases: rebuilding them per test pushed the suite past its hook budget when
 * every other DB suite was running in parallel.
 */

interface App {
  request: (path: string, init: RequestInit | undefined, env: unknown) => Promise<Response>;
}

const realFetch = globalThis.fetch;
const USER_ID = "11111111-1111-4111-8111-111111111111";

let deviceCtx: TestContext;
let practiceCtx: TestContext;
let device: App;
let practice: App;

async function call(app: App, ctx: TestContext, method: string, path: string, body?: unknown) {
  const init: RequestInit = { method, headers: { "Content-Type": "application/json" } };
  if (body !== undefined) init.body = JSON.stringify(body);
  const res = await app.request(path, init, { DB: ctx.db } as never);
  const json = (await res.json()) as Record<string, unknown>;
  if (!res.ok) throw new Error(String(json.error ?? res.status));
  return json;
}

function stubClient(): SupabaseClient {
  return {
    auth: { getSession: async () => ({ data: { session: { access_token: "test-token" } } }) },
  } as unknown as SupabaseClient;
}

/** Route the adapter's practice calls to the practice app, everything else to the device app. */
function routeFetch() {
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    if (url.startsWith("https://practice.test")) {
      return practice.request(url.slice("https://practice.test".length), init, {
        DB: practiceCtx.db,
      } as never);
    }
    return device.request(url, init, { DB: deviceCtx.db } as never);
  }) as typeof fetch;
}

// Same contract as the device's localStorage: the "this device is initialised"
// flag must survive between cycles, or every sync would re-upload the whole
// practice (and re-create rows another device had deleted).
function memoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, String(value)),
    removeItem: (key: string) => void map.delete(key),
  };
}

function engine() {
  return createSyncEngine({
    userId: USER_ID,
    local: httpLocalSyncApi,
    cloud: createHostedSyncAdapter({
      baseUrl: "https://practice.test",
      client: stubClient(),
      userId: USER_ID,
    }),
    storage: memoryStorage(),
    autoSync: () => false,
    isOnline: () => true,
  });
}

async function names(app: App, ctx: TestContext): Promise<string[]> {
  const body = await call(app, ctx, "GET", "/api/patients");
  return (body.patients as { first_name: string }[]).map((p) => p.first_name).sort();
}

/** Clear practice data + sync bookkeeping, keeping the schema and seeds. */
async function clearPractice(ctx: TestContext): Promise<void> {
  for (const table of ["patients", "sync_outbox", "sync_tombstones", "sync_deleted_rows", "sync_cursors"]) {
    await ctx.db.prepare(`DELETE FROM "${table}"`).run();
  }
  await ctx.db.prepare("UPDATE sync_state SET owner_user_id = NULL, last_pull_at = NULL, last_push_at = NULL, applying = 0").run();
}

// Two workerd instances plus two schema resets; at full-suite parallelism that
// start-up does not fit the 30 s hook budget every other suite uses.
beforeAll(async () => {
  deviceCtx = await createTestContext();
  await deviceCtx.resetDb();
  device = (await freshApp()) as unknown as App;
  practiceCtx = await createTestContext();
  await practiceCtx.resetDb();
  practice = (await freshApp()) as unknown as App;

  // First request runs the migrations + seeds on each side.
  await call(device, deviceCtx, "GET", "/api/sync/meta");
  await call(practice, practiceCtx, "GET", "/api/health");
  routeFetch();
}, 180_000);

afterAll(async () => {
  globalThis.fetch = realFetch;
  await deviceCtx.dispose();
  await practiceCtx.dispose();
}, 60_000);

beforeEach(async () => {
  await clearPractice(deviceCtx);
  await clearPractice(practiceCtx);
});

describe("desktop ↔ web practice round trip", () => {
  it("keeps records made offline on both sides after a sync", async () => {
    // The doctor registers a patient with no connection…
    await call(device, deviceCtx, "POST", "/api/patients", {
      first_name: "Offline",
      last_name: "Patient",
      phone: "5550101",
    });
    // …while the web app already has one this device has never seen.
    await call(practice, practiceCtx, "POST", "/api/patients", {
      first_name: "Web",
      last_name: "Patient",
      phone: "5550102",
    });

    const sync = engine();
    sync.start();
    await sync.syncNow("test");

    expect(await names(practice, practiceCtx)).toEqual(["Offline", "Web"]);
    expect(await names(device, deviceCtx)).toEqual(["Offline", "Web"]);
    sync.stop();
  }, 120_000);

  it("propagates a delete made on either side", async () => {
    await call(device, deviceCtx, "POST", "/api/patients", {
      first_name: "FromDevice",
      last_name: "Here",
    });
    await call(practice, practiceCtx, "POST", "/api/patients", {
      first_name: "FromWeb",
      last_name: "There",
    });

    const sync = engine();
    sync.start();
    await sync.syncNow("test");
    expect(await names(device, deviceCtx)).toEqual(["FromDevice", "FromWeb"]);

    // Deleted in the browser…
    const fromWeb = await call(practice, practiceCtx, "GET", "/api/patients");
    const webId = (fromWeb.patients as { id: number; first_name: string }[]).find(
      (p) => p.first_name === "FromWeb",
    )!.id;
    await call(practice, practiceCtx, "DELETE", `/api/patients/${webId}`);

    // …and pulled as a deletion, not left behind on the device.
    await sync.syncNow("test");
    expect(await names(device, deviceCtx)).toEqual(["FromDevice"]);

    // Deleted on the device; the web practice loses it too.
    const devicePatients = await call(device, deviceCtx, "GET", "/api/patients");
    const deviceId = (devicePatients.patients as { id: number; first_name: string }[]).find(
      (p) => p.first_name === "FromDevice",
    )!.id;
    await call(device, deviceCtx, "DELETE", `/api/patients/${deviceId}`);
    await sync.syncNow("test");
    expect(await names(practice, practiceCtx)).toEqual([]);
    sync.stop();
  }, 120_000);

  it("does not let a stale device resurrect a row the web app deleted", async () => {
    await call(practice, practiceCtx, "POST", "/api/patients", {
      first_name: "Doomed",
      last_name: "WebRow",
    });

    const sync = engine();
    sync.start();
    await sync.syncNow("test");
    expect(await names(device, deviceCtx)).toEqual(["Doomed"]);

    // The doctor edits the row offline, queueing an upload…
    const deviceRows = await call(device, deviceCtx, "GET", "/api/patients");
    const localId = (deviceRows.patients as { id: number }[])[0]!.id;
    await call(device, deviceCtx, "PUT", `/api/patients/${localId}`, {
      notes: "still working offline",
    });

    // …and the web app deletes it before the device's next sync, so the device
    // would otherwise push the row straight back.
    const listed = await call(practice, practiceCtx, "GET", "/api/patients");
    const id = (listed.patients as { id: number }[])[0]!.id;
    await call(practice, practiceCtx, "DELETE", `/api/patients/${id}`);

    await sync.syncNow("test");
    expect(await names(practice, practiceCtx)).toEqual([]);
    expect(await names(device, deviceCtx)).toEqual([]);
    sync.stop();
  }, 120_000);

  it("pulls the practice down onto a fresh install instead of duplicating seeds", async () => {
    await call(practice, practiceCtx, "POST", "/api/patients", {
      first_name: "Existing",
      last_name: "WebPractice",
    });
    const practiceOps = await call(practice, practiceCtx, "GET", "/api/operatories");

    const sync = engine();
    sync.start();
    await sync.syncNow("test");

    expect(await names(device, deviceCtx)).toEqual(["Existing"]);
    const deviceOps = await call(device, deviceCtx, "GET", "/api/operatories");
    expect((deviceOps.operatories as unknown[]).length).toBe(
      (practiceOps.operatories as unknown[]).length,
    );
    expect(sync.getStatus().pending).toBe(0);
    sync.stop();
  }, 120_000);
});
