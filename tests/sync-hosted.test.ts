import { afterEach, describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createHostedSyncAdapter } from "../src/client/lib/sync/hosted";

/**
 * The desktop half of device sync: a paired install talks to the practice
 * server's change feed with its signed-in session. No network here — `fetch`
 * is stubbed, so these pin down the request shapes the server depends on.
 */

const realFetch = globalThis.fetch;

function fakeClient(token = "token-123"): SupabaseClient {
  return {
    auth: {
      getSession: async () => ({ data: { session: token ? { access_token: token } : null } }),
    },
  } as unknown as SupabaseClient;
}

interface Captured {
  url: string;
  method: string;
  headers: Headers;
  body: unknown;
}

function stubFetch(handler: (call: Captured) => unknown) {
  const calls: Captured[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const call: Captured = {
      url: String(input),
      method: init.method ?? "GET",
      headers: new Headers(init.headers),
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(call);
    const result = handler(call);
    const status = (result as { status?: number }).status ?? 200;
    return new Response(JSON.stringify((result as { body?: unknown }).body ?? result), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  return calls;
}

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("hosted sync adapter", () => {
  it("pulls a page of changes with the cursor and the session token", async () => {
    const calls = stubFetch(() => ({
      rows: [{ sync_id: "s1", updated_at: "2026-01-01T00:00:01.000Z", first_name: "Ada" }],
    }));
    const adapter = createHostedSyncAdapter({
      baseUrl: "https://practice.test",
      client: fakeClient(),
      userId: "user-1",
    });

    const rows = await adapter.pull(
      "patients",
      { updated_at: "2026-01-01T00:00:00.000Z", sync_id: "s0" },
      50,
    );

    expect(rows).toHaveLength(1);
    expect(rows[0].sync_id).toBe("s1");
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(
      "https://practice.test/api/device-sync/changes?entity=patients&limit=50&cursor_updated_at=2026-01-01T00%3A00%3A00.000Z&cursor_sync_id=s0",
    );
    expect(calls[0].headers.get("Authorization")).toBe("Bearer token-123");
  });

  it("pushes a change and uses the server's echo as the new baseline", async () => {
    const calls = stubFetch(() => ({
      applied: 1,
      echo: [{ sync_id: "s2", updated_at: "2026-01-01T00:00:02.000Z", first_name: "New" }],
    }));
    const adapter = createHostedSyncAdapter({
      baseUrl: "https://practice.test",
      client: fakeClient(),
      userId: "user-1",
    });

    const echo = await adapter.pushUpserts("patients", [
      { sync_id: "s2", first_name: "New" },
    ]);

    expect(echo).toHaveLength(1);
    expect(echo[0].updated_at).toBe("2026-01-01T00:00:02.000Z");
    expect(calls[0].method).toBe("POST");
    const body = calls[0].body as { changes: { entity: string; op: string }[] };
    expect(body.changes[0]).toMatchObject({ entity: "patients", op: "upsert" });
  });

  it("sends deletes as tombstones the server turns into a hard delete", async () => {
    const calls = stubFetch(() => ({ applied: 1, echo: [] }));
    const adapter = createHostedSyncAdapter({
      baseUrl: "https://practice.test",
      client: fakeClient(),
      userId: "user-1",
    });

    await adapter.softDelete("patients", ["s3"]);

    const body = calls[0].body as {
      changes: { entity: string; op: string; row: { sync_id: string } }[];
    };
    expect(body.changes[0]).toMatchObject({
      entity: "patients",
      op: "delete",
      row: { sync_id: "s3" },
    });
  });

  it("asks the practice whether it has been used yet", async () => {
    stubFetch(() => ({ initialized: false }));
    const adapter = createHostedSyncAdapter({
      baseUrl: "https://practice.test",
      client: fakeClient(),
      userId: "user-1",
    });
    await expect(adapter.isAccountInitialized()).resolves.toBe(false);
  });

  it("surfaces the server's message when the session is rejected", async () => {
    stubFetch(() => ({ status: 401, body: { error: "Sign in to continue." } }));
    const adapter = createHostedSyncAdapter({
      baseUrl: "https://practice.test",
      client: fakeClient(""),
      userId: "user-1",
    });
    await expect(adapter.pull("patients", null)).rejects.toThrow("Sign in to continue.");
  });
});
