import { beforeEach, afterEach, describe, expect, it } from "vitest";
import { createTestContext, freshApp, jsonRequest, type TestContext } from "./helpers";

/**
 * Device sync: a desktop install works in its own database and exchanges
 * changes with the hosted practice (the web app's records). These exercise the
 * server half — the change feed a device pulls and the apply path it pushes
 * into — against the real schema and triggers.
 */

let ctx: TestContext;
let app: Awaited<ReturnType<typeof freshApp>>;

async function call<T>(
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  body?: unknown,
): Promise<T> {
  const req = jsonRequest(method, path, body);
  const res = await app.fetch(new Request(`http://local${req.path}`, req.init), {
    DB: ctx.db,
  } as never);
  const json = (await res.json()) as T & { error?: string };
  if (!res.ok) throw new Error(json.error ?? `${res.status}`);
  return json;
}

interface ChangeRow {
  sync_id: string;
  updated_at: string;
  deleted_at?: string | null;
  first_name?: string;
}

async function changes(
  cursor?: { updated_at: string; sync_id: string },
): Promise<ChangeRow[]> {
  const query = new URLSearchParams({ entity: "patients" });
  if (cursor) {
    query.set("cursor_updated_at", cursor.updated_at);
    query.set("cursor_sync_id", cursor.sync_id);
  }
  const page = await call<{ rows: ChangeRow[] }>(
    "GET",
    `/api/device-sync/changes?${query.toString()}`,
  );
  return page.rows;
}

beforeEach(async () => {
  ctx = await createTestContext();
  await ctx.resetDb();
  app = await freshApp();
  // The middleware migrates and seeds on the first request.
  await call("GET", "/api/sync/meta");
});

afterEach(async () => {
  await ctx.dispose();
});

describe("device sync: pulling the practice", () => {
  it("serves practice rows in the cloud shape, then resumes after the cursor", async () => {
    await call("POST", "/api/patients", { first_name: "Ada", last_name: "Lovelace" });

    const rows = await changes();
    expect(rows).toHaveLength(1);
    expect(rows[0].sync_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(rows[0].first_name).toBe("Ada");
    expect(Date.parse(rows[0].updated_at)).toBeGreaterThan(0);

    const after = await changes({
      updated_at: rows[0].updated_at,
      sync_id: rows[0].sync_id,
    });
    expect(after).toHaveLength(0);
  });

  it("advances updated_at on an edit, so the web app's changes reach the device", async () => {
    const created = await call<{ patient: { id: number } }>("POST", "/api/patients", {
      first_name: "Grace",
      last_name: "Hopper",
    });
    const [before] = await changes();

    // A real edit made through the ordinary API (which is what the web app
    // does) must move the row past the device's cursor.
    await new Promise((resolve) => setTimeout(resolve, 10));
    await call("PUT", `/api/patients/${created.patient.id}`, { phone: "5550100" });

    const rows = await changes(before);
    expect(rows).toHaveLength(1);
    expect(rows[0].sync_id).toBe(before.sync_id);
    expect(Date.parse(rows[0].updated_at)).toBeGreaterThan(Date.parse(before.updated_at));
  });

  it("reports tombstones for rows the web app deleted", async () => {
    const created = await call<{ patient: { id: number } }>("POST", "/api/patients", {
      first_name: "Delete",
      last_name: "Me",
    });
    const [before] = await changes();

    await new Promise((resolve) => setTimeout(resolve, 10));
    await call("DELETE", `/api/patients/${created.patient.id}`);

    const rows = await changes(before);
    expect(rows).toHaveLength(1);
    expect(rows[0].sync_id).toBe(before.sync_id);
    expect(rows[0].deleted_at).toBeTruthy();
    expect(rows[0].first_name).toBeUndefined();
  });
});

describe("device sync: pushing a device's changes", () => {
  it("writes new rows into the practice and returns their server timestamp", async () => {
    const syncId = "11111111-2222-4333-8444-555555555555";
    const applied = await call<{ applied: number; echo: ChangeRow[] }>(
      "POST",
      "/api/device-sync/apply",
      {
        changes: [
          {
            entity: "patients",
            op: "upsert",
            row: {
              sync_id: syncId,
              first_name: "Offline",
              last_name: "Patient",
              phone: "5550199",
            },
          },
        ],
      },
    );

    expect(applied.applied).toBe(1);
    expect(applied.echo).toHaveLength(1);
    expect(applied.echo[0].sync_id).toBe(syncId);
    expect(Date.parse(applied.echo[0].updated_at)).toBeGreaterThan(0);

    const list = await call<{ patients: { first_name: string }[] }>("GET", "/api/patients");
    expect(list.patients.map((p) => p.first_name)).toContain("Offline");

    // The pushed row is part of the feed, so a second device downloads it.
    const page = await call<{ rows: ChangeRow[] }>(
      "GET",
      "/api/device-sync/changes?entity=patients",
    );
    expect(page.rows.some((row) => row.sync_id === syncId)).toBe(true);
  });

  it("deletes a row pushed by a device (hard delete + tombstone for other devices)", async () => {
    const syncId = "66666666-7777-4888-8999-aaaaaaaaaaaa";
    await call("POST", "/api/device-sync/apply", {
      changes: [
        {
          entity: "patients",
          op: "upsert",
          row: { sync_id: syncId, first_name: "Gone", last_name: "Soon" },
        },
      ],
    });
    const beforeDelete = await changes();

    await call("POST", "/api/device-sync/apply", {
      changes: [{ entity: "patients", op: "delete", row: { sync_id: syncId } }],
    });

    const list = await call<{ patients: { first_name: string }[] }>("GET", "/api/patients");
    expect(list.patients.map((p) => p.first_name)).not.toContain("Gone");

    const cursor = beforeDelete[beforeDelete.length - 1];
    const after = await changes(cursor ? { updated_at: cursor.updated_at, sync_id: cursor.sync_id } : undefined);
    expect(after.some((row) => row.sync_id === syncId && row.deleted_at)).toBe(true);
  });

  it("refuses to resurrect a row another device deleted, and says so", async () => {
    const syncId = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";
    await call("POST", "/api/device-sync/apply", {
      changes: [
        {
          entity: "patients",
          op: "upsert",
          row: { sync_id: syncId, first_name: "Stale", last_name: "Copy" },
        },
      ],
    });
    await call("POST", "/api/device-sync/apply", {
      changes: [{ entity: "patients", op: "delete", row: { sync_id: syncId } }],
    });

    // A device that never heard about the delete pushes its old copy again.
    const retried = await call<{ echo: ChangeRow[]; applied: number }>(
      "POST",
      "/api/device-sync/apply",
      {
        changes: [
          {
            entity: "patients",
            op: "upsert",
            row: { sync_id: syncId, first_name: "Stale", last_name: "Copy" },
          },
        ],
      },
    );
    expect(retried.applied).toBe(0);
    expect(retried.echo).toHaveLength(1);
    expect(retried.echo[0].deleted_at).toBeTruthy();

    const list = await call<{ patients: { first_name: string }[] }>("GET", "/api/patients");
    expect(list.patients.map((p) => p.first_name)).not.toContain("Stale");
  });

  it("refuses an unknown table instead of writing it", async () => {
    const res = await app.fetch(
      new Request("http://local/api/device-sync/apply", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          changes: [{ entity: "not_a_table", op: "upsert", row: { sync_id: "x" } }],
        }),
      }),
      { DB: ctx.db } as never,
    );
    expect(res.status).toBe(400);
  });
});

describe("device sync: practice state", () => {
  it("tells a fresh device whether the practice has been used", async () => {
    const state = await call<{ initialized: boolean }>("GET", "/api/device-sync/state");
    expect(state.initialized).toBe(true); // seeded operatories
  });

  it("reports timestamps for the rows a device is about to overwrite", async () => {
    const created = await call<{ patient: { id: number } }>("POST", "/api/patients", {
      first_name: "Stamp",
      last_name: "Check",
    });
    const [row] = await changes();
    const stamps = await call<{
      rows: { sync_id: string; updated_at: string }[];
    }>(
      "GET",
      `/api/device-sync/timestamps?entity=patients&sync_ids=${encodeURIComponent(row.sync_id)}`,
    );
    expect(stamps.rows).toHaveLength(1);
    expect(stamps.rows[0].sync_id).toBe(row.sync_id);
    expect(stamps.rows[0].updated_at).toBe(row.updated_at);
    expect(created.patient.id).toBeGreaterThan(0);
  });
});
