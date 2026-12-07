import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKUP_TABLES } from "../src/server/backup";
import { createTestContext, freshApp, jsonRequest, type TestContext } from "./helpers";

let ctx: TestContext;
let app: Awaited<ReturnType<typeof freshApp>>;

beforeAll(async () => {
  ctx = await createTestContext();
});

afterAll(async () => {
  await ctx.dispose();
});

beforeEach(async () => {
  await ctx.resetDb();
  app = await freshApp();
});

// Prime the first-request seed so lookups exist.
async function prime() {
  await app.request("/api/health", undefined, { DB: ctx.db });
}

async function seedPracticeData() {
  await prime();
  const { path, init } = jsonRequest("POST", "/api/patients", {
    first_name: "Import",
    last_name: "Tester",
    email: "import@example.test",
    phone: "555-0100",
  });
  const res = await app.request(path, init, { DB: ctx.db });
  expect(res.status).toBe(201);
  const { patient } = (await res.json()) as { patient: { id: number } };

  const note = jsonRequest("POST", "/api/clinical-notes", {
    patient_id: patient.id,
    body: "Pre-import clinical note",
  });
  await app.request(note.path, note.init, { DB: ctx.db });

  const ops = await app.request("/api/operatories", undefined, { DB: ctx.db });
  const { operatories } = (await ops.json()) as { operatories: { id: number }[] };

  const appt = jsonRequest("POST", "/api/appointments", {
    patient_id: patient.id,
    operatory_id: operatories[0].id,
    start_time: "2026-09-18T09:00:00",
    end_time: "2026-09-18T09:30:00",
    status: "completed",
  });
  const apptRes = await app.request(appt.path, appt.init, { DB: ctx.db });
  expect(apptRes.status).toBe(201);
  return patient.id;
}

async function fetchExport(): Promise<Record<string, unknown>> {
  const res = await app.request("/api/backup/export", undefined, { DB: ctx.db });
  expect(res.status).toBe(200);
  expect(res.headers.get("Content-Disposition")).toContain("attachment");
  return (await res.json()) as Record<string, unknown>;
}

describe("GET /api/backup/export", () => {
  it("dumps every data table with format metadata", async () => {
    await seedPracticeData();
    const payload = (await fetchExport()) as {
      format: string;
      version: number;
      created_at: string;
      tables: Record<string, unknown[]>;
    };

    expect(payload.format).toBe("dental-canvas-backup");
    expect(typeof payload.version).toBe("number");
    expect(payload.created_at).toBeTruthy();

    // Every data table must be present (empty or not).
    for (const table of [
      "settings",
      "operatories",
      "practitioners",
      "treatment_types",
      "patients",
      "appointments",
      "clinical_notes",
      "dentist_notes",
    ]) {
      expect(Array.isArray(payload.tables[table])).toBe(true);
    }

    expect(payload.tables.patients).toHaveLength(1);
    expect(payload.tables.appointments).toHaveLength(1);
    // Derived data is excluded.
    expect(payload.tables.search_index).toBeUndefined();
    expect(payload.tables.backups).toBeUndefined();
  });

  it("captures settings including profile and backup keys", async () => {
    await seedPracticeData();
    const put = await app.request(
      "/api/settings",
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ doctor_name: "Sarah", auto_backup_interval_minutes: "60" }),
      },
      { DB: ctx.db },
    );
    expect(put.status).toBe(200);

    const payload = (await fetchExport()) as { tables: { settings: { key: string; value: string }[] } };
    const settings = Object.fromEntries(payload.tables.settings.map((r) => [r.key, r.value]));
    expect(settings.doctor_name).toBe("Sarah");
    expect(settings.auto_backup_interval_minutes).toBe("60");
  });
});

describe("POST /api/backup/import", () => {
  it("round-trips: export → wipe → import restores identical data", async () => {
    await seedPracticeData();
    const original = (await fetchExport()) as {
      tables: Record<string, { id: number }[]>;
    };

    // Simulate data loss: wipe the source tables directly.
    for (const table of ["appointments", "clinical_notes", "patients"]) {
      await ctx.db.prepare(`DELETE FROM ${table}`).run();
    }
    const afterWipe = await app.request("/api/patients", undefined, { DB: ctx.db });
    expect(((await afterWipe.json()) as { patients: unknown[] }).patients).toHaveLength(0);

    // Import the saved export.
    const imp = await app.request(
      "/api/backup/import",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(original),
      },
      { DB: ctx.db },
    );
    expect(imp.status).toBe(200);
    const impData = (await imp.json()) as { ok: boolean; imported_rows: number };
    expect(impData.ok).toBe(true);
    expect(impData.imported_rows).toBeGreaterThan(0);

    // Verify the data came back with the SAME ids (FK integrity).
    const patients = await app.request("/api/patients", undefined, { DB: ctx.db });
    const patientsData = (await patients.json()) as { patients: { id: number; last_name: string }[] };
    expect(patientsData.patients).toHaveLength(1);
    expect(patientsData.patients[0].id).toBe(original.tables.patients[0].id);
    expect(patientsData.patients[0].last_name).toBe("Tester");

    const appts = await app.request("/api/appointments", undefined, { DB: ctx.db });
    const apptsData = (await appts.json()) as { appointments: { patient_id: number }[] };
    expect(apptsData.appointments).toHaveLength(1);
    expect(apptsData.appointments[0].patient_id).toBe(original.tables.patients[0].id);
  });

  it("names a table it could not restore instead of reporting zero rows", async () => {
    await seedPracticeData();
    const payload = (await fetchExport()) as { tables: Record<string, unknown[]> };
    // A backup from a newer build can carry a column this schema does not have.
    payload.tables.patients = [
      { ...(payload.tables.patients[0] as Record<string, unknown>), column_from_the_future: "x" },
    ];

    const res = await app.request(
      "/api/backup/import",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) },
      { DB: ctx.db },
    );
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: string; failed_tables: string[]; restored: Record<string, number> };
    expect(body.failed_tables).toContain("patients");
    expect(body.error).toContain("patients");
    // The tables that did import are still reported, so the UI can explain
    // exactly what state the practice is in.
    expect(body.restored.settings).toBeGreaterThan(0);
  });

  it("takes a pre-import safety snapshot automatically", async () => {
    await seedPracticeData();
    const before = (await fetchExport()) as { tables: Record<string, unknown[]> };

    const imp = await app.request(
      "/api/backup/import",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(before),
      },
      { DB: ctx.db },
    );
    expect(imp.status).toBe(200);

    const snaps = await app.request("/api/backup/snapshots", undefined, { DB: ctx.db });
    const snapsData = (await snaps.json()) as { snapshots: { trigger: string }[] };
    expect(snapsData.snapshots.some((s) => s.trigger === "pre-import")).toBe(true);
  });

  it("rejects non-backup JSON and wrong versions", async () => {
    await prime();

    const notBackup = await app.request(
      "/api/backup/import",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hello: "world" }),
      },
      { DB: ctx.db },
    );
    expect(notBackup.status).toBe(400);

    const futureVersion = await app.request(
      "/api/backup/import",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ format: "dental-canvas-backup", version: 999, tables: {} }),
      },
      { DB: ctx.db },
    );
    expect(futureVersion.status).toBe(400);

    const broken = await app.request(
      "/api/backup/import",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: "{not json" },
      { DB: ctx.db },
    );
    expect(broken.status).toBe(400);
  });
});

describe("POST /api/backup/inspect", () => {
  it("previews a backup without importing", async () => {
    await seedPracticeData();
    const original = await fetchExport();

    // Change data after the export — inspect must show the OLD counts.
    const { path, init } = jsonRequest("POST", "/api/patients", {
      first_name: "Second",
      last_name: "Patient",
    });
    await app.request(path, init, { DB: ctx.db });

    const res = await app.request(
      "/api/backup/inspect",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(original),
      },
      { DB: ctx.db },
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as { ok: boolean; counts: Record<string, number> };
    expect(data.ok).toBe(true);
    expect(data.counts.patients).toBe(1);
    expect(data.counts.appointments).toBe(1);
  });

  it("rejects invalid files", async () => {
    await prime();
    const res = await app.request(
      "/api/backup/inspect",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: "[]" },
      { DB: ctx.db },
    );
    expect(res.status).toBe(400);
  });
});

describe("snapshots", () => {
  it("creates a manual snapshot with table counts", async () => {
    await seedPracticeData();
    const res = await app.request("/api/backup/snapshots", { method: "POST" }, { DB: ctx.db });
    expect(res.status).toBe(201);
    const { snapshot } = (await res.json()) as {
      snapshot: { id: number; trigger: string; table_counts: Record<string, number>; size_bytes: number };
    };
    expect(snapshot.trigger).toBe("user");
    expect(snapshot.table_counts.patients).toBe(1);
    expect(snapshot.size_bytes).toBeGreaterThan(0);
  });

  it("downloads a snapshot payload that passes validation", async () => {
    await seedPracticeData();
    const created = await app.request("/api/backup/snapshots", { method: "POST" }, { DB: ctx.db });
    const { snapshot } = (await created.json()) as { snapshot: { id: number } };

    const dl = await app.request(`/api/backup/snapshots/${snapshot.id}`, undefined, { DB: ctx.db });
    expect(dl.status).toBe(200);
    const payload = (await dl.json()) as { format: string; tables: Record<string, unknown[]> };
    expect(payload.format).toBe("dental-canvas-backup");
    expect(Array.isArray(payload.tables.patients)).toBe(true);
  });

  it("deletes a snapshot", async () => {
    await seedPracticeData();
    const created = await app.request("/api/backup/snapshots", { method: "POST" }, { DB: ctx.db });
    const { snapshot } = (await created.json()) as { snapshot: { id: number } };

    const del = await app.request(`/api/backup/snapshots/${snapshot.id}`, { method: "DELETE" }, { DB: ctx.db });
    expect(del.status).toBe(200);

    const gone = await app.request(`/api/backup/snapshots/${snapshot.id}`, undefined, { DB: ctx.db });
    expect(gone.status).toBe(404);
  });

  it("restores from a stored snapshot", async () => {
    await seedPracticeData();
    const created = await app.request("/api/backup/snapshots", { method: "POST" }, { DB: ctx.db });
    const { snapshot } = (await created.json()) as { snapshot: { id: number } };

    // Delete the patient, then roll back.
    const patients = await app.request("/api/patients", undefined, { DB: ctx.db });
    const { patients: list } = (await patients.json()) as { patients: { id: number }[] };
    await app.request(`/api/patients/${list[0].id}`, { method: "DELETE" }, { DB: ctx.db });

    const restore = await app.request(
      `/api/backup/snapshots/${snapshot.id}/restore`,
      { method: "POST" },
      { DB: ctx.db },
    );
    expect(restore.status).toBe(200);

    const after = await app.request("/api/patients", undefined, { DB: ctx.db });
    expect(((await after.json()) as { patients: unknown[] }).patients).toHaveLength(1);

    // And the restore itself left a pre-restore safety snapshot.
    const snaps = await app.request("/api/backup/snapshots", undefined, { DB: ctx.db });
    const snapsData = (await snaps.json()) as { snapshots: { trigger: string }[] };
    expect(snapsData.snapshots.some((s) => s.trigger === "pre-restore")).toBe(true);
  });
});

describe("auto-backup", () => {
  it("is disabled by default (interval 0) and skips when disabled", async () => {
    await prime();
    const settings = await app.request("/api/backup/settings", undefined, { DB: ctx.db });
    const settingsData = (await settings.json()) as { settings: { auto_backup_interval_minutes: number; auto_backup_keep: number } };
    expect(settingsData.settings.auto_backup_interval_minutes).toBe(0);
    expect(settingsData.settings.auto_backup_keep).toBe(10);

    const res = await app.request("/api/backup/auto", { method: "POST" }, { DB: ctx.db });
    expect(res.status).toBe(200);
    const data = (await res.json()) as { skipped: boolean };
    expect(data.skipped).toBe(true);
  });

  it("creates an auto snapshot when enabled", async () => {
    await prime();
    const put = await app.request(
      "/api/backup/settings",
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ auto_backup_interval_minutes: 60, auto_backup_keep: 3 }),
      },
      { DB: ctx.db },
    );
    expect(put.status).toBe(200);

    const res = await app.request("/api/backup/auto", { method: "POST" }, { DB: ctx.db });
    expect(res.status).toBe(201);
    const { snapshot } = (await res.json()) as { snapshot: { kind: string; trigger: string } };
    expect(snapshot.kind).toBe("auto");
    expect(snapshot.trigger).toBe("timer");
  });

  it("prunes old auto snapshots, keeping the configured number", async () => {
    await seedPracticeData();
    // Enable auto-backup (interval > 0) — otherwise /api/backup/auto skips.
    await app.request(
      "/api/backup/settings",
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ auto_backup_interval_minutes: 60, auto_backup_keep: 2 }),
      },
      { DB: ctx.db },
    );

    // Four auto snapshots back-to-back.
    for (let i = 0; i < 4; i++) {
      const res = await app.request("/api/backup/auto", { method: "POST" }, { DB: ctx.db });
      expect(res.status).toBe(201);
    }

    const snaps = await app.request("/api/backup/snapshots", undefined, { DB: ctx.db });
    const snapsData = (await snaps.json()) as { snapshots: { kind: string }[]; stats: { count: number } };
    const autoCount = snapsData.snapshots.filter((s) => s.kind === "auto").length;
    expect(autoCount).toBeLessThanOrEqual(2);
  });

  it("persists schedule settings across a simulated redeploy", async () => {
    await prime();
    await app.request(
      "/api/backup/settings",
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ auto_backup_interval_minutes: 30, auto_backup_keep: 5 }),
      },
      { DB: ctx.db },
    );

    const app2 = await freshApp();
    await app2.request("/api/health", undefined, { DB: ctx.db });
    const res = await app2.request("/api/backup/settings", undefined, { DB: ctx.db });
    const data = (await res.json()) as { settings: { auto_backup_interval_minutes: number; auto_backup_keep: number } };
    expect(data.settings.auto_backup_interval_minutes).toBe(30);
    expect(data.settings.auto_backup_keep).toBe(5);
  });

  it("validates bounds on schedule updates", async () => {
    await prime();
    const res = await app.request(
      "/api/backup/settings",
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ auto_backup_interval_minutes: -5 }),
      },
      { DB: ctx.db },
    );
    expect(res.status).toBe(400);
  });
});

// ── Patient image bytes (v3 base64 blob transport) ─────────────────

/** Upload one real image through the live API (db storage is the default). */
async function uploadImage(patientId: number, bytes: Uint8Array): Promise<{ key: string; id: number }> {
  const upReq = jsonRequest("POST", `/api/patients/${patientId}/images/uploads`, {
    files: [{ name: "xray.jpg", type: "image/jpeg", size: bytes.byteLength }],
  });
  const upRes = await app.request(upReq.path, upReq.init, { DB: ctx.db });
  expect(upRes.status).toBe(200);
  const { uploads } = (await upRes.json()) as { uploads: { key: string; upload_url: string }[] };
  const key = uploads[0].key;

  // db-mode upload_url is a relative /api/image-file URL on the same app.
  const putUrl = new URL(uploads[0].upload_url, "http://localhost");
  const put = await app.request(
    `${putUrl.pathname}${putUrl.search}`,
    { method: "PUT", headers: { "Content-Type": "image/jpeg" }, body: bytes.buffer as ArrayBuffer },
    { DB: ctx.db },
  );
  expect(put.status).toBe(201);

  const finReq = jsonRequest("POST", `/api/patients/${patientId}/images`, {
    files: [{ key, mime_type: "image/jpeg", size_bytes: bytes.byteLength, kind: "xray", label: "PA 36" }],
  });
  const finRes = await app.request(finReq.path, finReq.init, { DB: ctx.db });
  expect(finRes.status).toBe(201);
  const { images } = (await finRes.json()) as { images: { id: number }[] };
  return { key, id: images[0].id };
}

async function rawBlobRow(key: string): Promise<{ data: unknown; mime_type: string } | null> {
  return await ctx.db
    .prepare("SELECT data, mime_type FROM patient_image_blobs WHERE file_key = ?")
    .bind(key)
    .first<{ data: unknown; mime_type: string }>();
}

describe("backup includes patient image bytes", () => {
  it("exports image blobs as decodable base64 and round-trips them through import", async () => {
    const pid = await seedPracticeData();
    const imageBytes = new Uint8Array(1024).map((_, i) => i % 251); // non-trivial binary
    const img = await uploadImage(pid, imageBytes);

    const payload = (await fetchExport()) as {
      tables: { patient_image_blobs: { file_key: string; data_base64: string; data?: unknown }[] };
      image_files: { file_key: string; mime_type: string; created_at: string; data_base64: string }[];
    };

    // The transport column is present and decodes to the exact bytes.
    const rows = payload.tables.patient_image_blobs;
    expect(rows).toHaveLength(1);
    expect(rows[0].file_key).toBe(img.key);
    expect(typeof rows[0].data_base64).toBe("string");
    const decoded = Uint8Array.from(atob(rows[0].data_base64), (ch) => ch.charCodeAt(0));
    expect(decoded).toEqual(imageBytes);
    // No binary field leaks into the JSON as a mangled object.
    expect(rows[0].data).toBeUndefined();

    // Simulate data loss and restore.
    await ctx.db.prepare("DELETE FROM patient_image_blobs").run();
    await ctx.db.prepare("DELETE FROM patient_images").run();
    const imp = await app.request(
      "/api/backup/import",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) },
      { DB: ctx.db },
    );
    expect(imp.status).toBe(200);

    // The blob bytes are back, byte for byte, under the same key.
    const blobRow = await rawBlobRow(img.key);
    expect(blobRow).not.toBeNull();
    const restored = blobRow!.data instanceof ArrayBuffer ? new Uint8Array(blobRow!.data) : Uint8Array.from(blobRow!.data as number[]);
    expect(restored).toEqual(imageBytes);
    expect(blobRow!.mime_type).toBe("image/jpeg");

    // And the image is served back intact through the normal endpoint.
    const serve = await app.request(`/api/image-file?key=${encodeURIComponent(img.key)}`, undefined, { DB: ctx.db });
    expect(serve.status).toBe(200);
    expect(new Uint8Array(await serve.arrayBuffer())).toEqual(imageBytes);

    // The export does not inline blobs — it attaches real bytes under image_files
    // keyed by file_key, so a truncated/partial export can never drop images.
    const exported = (await fetchExport()) as {
      tables: Record<string, unknown[]>;
      image_files: { file_key: string; mime_type: string; created_at: string; data_base64: string }[];
    };
    expect(exported.image_files).toEqual([
      expect.objectContaining({
        file_key: img.key,
        mime_type: "image/jpeg",
        data_base64: expect.any(String),
      }),
    ]);

    // Simulate a partial/stale export: the portable tables copy lost the
    // blob rows while the top-level image_files attachment survived (the
    // client-side folder backup periodically ships only part of the payload).
    // The bytes must restore from image_files alone.
    const wiped = {
      ...payload,
      tables: { ...payload.tables, patient_image_blobs: [] as unknown[] },
    };
    expect(wiped.tables.patient_image_blobs).toHaveLength(0);
    expect(wiped.image_files).toHaveLength(1);

    // Import the surviving export: tables restore (rows are gone, so 0 rows),
    // but the image bytes come back byte-for-byte via image_files.
    const imp2 = await app.request(
      "/api/backup/import",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(wiped) },
      { DB: ctx.db },
    );
    expect(imp2.status).toBe(200);
    const impData = (await imp2.json()) as { ok: boolean; restored: { patient_image_blobs: number }; imported_rows: number };
    expect(impData.ok).toBe(true);
    expect(impData.restored.patient_image_blobs).toBe(1);

    const blobRow2 = await rawBlobRow(img.key);
    expect(blobRow2).not.toBeNull();
    const restored2 = blobRow2!.data instanceof ArrayBuffer ? new Uint8Array(blobRow2!.data) : Uint8Array.from(blobRow2!.data as number[]);
    expect(restored2).toEqual(imageBytes);
    expect(blobRow2!.mime_type).toBe("image/jpeg");
  });

  it("includes image blobs in snapshots and their downloads", async () => {
    const pid = await seedPracticeData();
    const imageBytes = new Uint8Array([1, 2, 3, 250, 251, 252]);
    await uploadImage(pid, imageBytes);

    const created = await app.request("/api/backup/snapshots", { method: "POST" }, { DB: ctx.db });
    const { snapshot } = (await created.json()) as { snapshot: { id: number; table_counts: Record<string, number> } };
    expect(snapshot.table_counts.patient_image_blobs).toBe(1);

    const dl = await app.request(`/api/backup/snapshots/${snapshot.id}`, undefined, { DB: ctx.db });
    const payload = (await dl.json()) as { tables: { patient_image_blobs: { data_base64?: string }[] } };
    expect(payload.tables.patient_image_blobs[0].data_base64).toBeTruthy();
  });

  it("skips corrupt blob rows instead of failing the export", async () => {
    const pid = await seedPracticeData();
    await uploadImage(pid, new Uint8Array([9, 8, 7]));
    // Simulate a runtime that materialized the blob into something unusable:
    // X'00' is a valid-but-empty BLOB, which dumpImageBlobs must skip.
    await ctx.db.prepare("UPDATE patient_image_blobs SET data = X''").run();

    const payload = (await fetchExport()) as { tables: { patient_image_blobs: unknown[] } };
    expect(payload.tables.patient_image_blobs).toHaveLength(0);
  });

  it("restores real image bytes byte-perfect through a full export → wipe → import", async () => {
    const pid = await seedPracticeData();
    const imageBytes = new Uint8Array([1, 2, 3, 250, 251, 252, 7, 8, 9, 200]);
    const img = await uploadImage(pid, imageBytes);

    const payload = (await fetchExport()) as {
      tables: Record<string, unknown[]>;
      image_files: { file_key: string; mime_type: string; data_base64: string }[];
    };
    expect(payload.image_files).toHaveLength(1);
    expect(payload.image_files[0]!.file_key).toBe(img.key);

    // Wipe every copy of the image data and metadata, then import.
    await ctx.db.prepare("DELETE FROM patient_image_blobs").run();
    await ctx.db.prepare("DELETE FROM patient_images").run();
    const imp = await app.request(
      "/api/backup/import",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) },
      { DB: ctx.db },
    );
    expect(imp.status).toBe(200);
    const impData = (await imp.json()) as { ok: boolean; restored: { patient_image_blobs: number } };
    expect(impData.ok).toBe(true);
    expect(impData.restored.patient_image_blobs).toBe(1);

    // The real bytes are back, keyed by the same file_key, served through the
    // normal endpoint.
    const blobRow2 = await rawBlobRow(img.key);
    expect(blobRow2).not.toBeNull();
    const restored2 = blobRow2!.data instanceof ArrayBuffer ? new Uint8Array(blobRow2!.data) : Uint8Array.from(blobRow2!.data as number[]);
    expect(restored2).toEqual(imageBytes);
    expect(blobRow2!.mime_type).toBe("image/jpeg");

    const serve = await app.request(`/api/image-file?key=${encodeURIComponent(img.key)}`, undefined, { DB: ctx.db });
    expect(serve.status).toBe(200);
    expect(new Uint8Array(await serve.arrayBuffer())).toEqual(imageBytes);
  });
});

// ── Bucket-backed images (s3/r2) ───────────────────────────────────
// With a bucket provider the browser uploads straight to the bucket, so
// `patient_image_blobs` stays empty. The export has to pull the real bytes in,
// or an import restores image rows pointing at objects that aren't there.
describe("bucket-backed patient images", () => {
  const PUBLIC_BASE = "https://cdn.dental.test";
  const imageBytes = new Uint8Array([10, 20, 30, 240, 250, 5, 6, 7]);

  afterEach(() => vi.unstubAllGlobals());

  /** Point storage at an R2-style bucket with a public read base URL. */
  async function useBucketStorage() {
    const res = await app.request(
      "/api/storage/config",
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          provider: "r2",
          endpoint: "https://r2.dental.test",
          region: "auto",
          bucket: "dental-canvas",
          access_key_id: "AKIDEXAMPLE",
          secret_access_key: "secret",
          public_base_url: PUBLIC_BASE,
        }),
      },
      { DB: ctx.db },
    );
    expect(res.status).toBe(200);
  }

  /** Register metadata for a file the browser already PUT into the bucket. */
  async function registerBucketImage(patientId: number, key: string): Promise<void> {
    const fin = jsonRequest("POST", `/api/patients/${patientId}/images`, {
      files: [{ key, mime_type: "image/jpeg", size_bytes: imageBytes.byteLength, kind: "xray", label: "BW 12" }],
    });
    const res = await app.request(fin.path, fin.init, { DB: ctx.db });
    expect(res.status).toBe(201);
    // Nothing reached the database — this is the bucket-only state.
    expect(await rawBlobRow(key)).toBeNull();
  }

  function stubBucket(): string[] {
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      calls.push(url);
      if (!url.startsWith(`${PUBLIC_BASE}/`)) return new Response("not found", { status: 404 });
      return new Response(imageBytes, { status: 200, headers: { "Content-Type": "image/jpeg" } });
    });
    return calls;
  }

  it("downloads the real file into the export and restores it on import", async () => {
    const pid = await seedPracticeData();
    await useBucketStorage();
    const key = `patients/${pid}/2026/10/bucket-xray.jpg`;
    await registerBucketImage(pid, key);

    const calls = stubBucket();
    const payload = (await fetchExport()) as {
      tables: { patient_images: { file_key: string }[]; patient_image_blobs: { file_key: string; data_base64: string }[] };
      image_files: { file_key: string; mime_type: string; created_at: string; data_base64: string }[];
    };

    // The bucket object was fetched by its public URL …
    expect(calls).toContain(`${PUBLIC_BASE}/${key}`);
    // … and the export carries the real bytes for that image.
    expect(payload.image_files).toHaveLength(1);
    expect(payload.image_files[0]).toMatchObject({ file_key: key, mime_type: "image/jpeg" });
    const decoded = Uint8Array.from(atob(payload.image_files[0].data_base64), (ch) => ch.charCodeAt(0));
    expect(decoded).toEqual(imageBytes);
    // Metadata still travels in its own table (restore order depends on it).
    expect(payload.tables.patient_images).toHaveLength(1);

    // Import into the same install after losing every copy of the image data.
    await ctx.db.prepare("DELETE FROM patient_image_blobs").run();
    await ctx.db.prepare("DELETE FROM patient_images").run();
    const imp = await app.request(
      "/api/backup/import",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) },
      { DB: ctx.db },
    );
    expect(imp.status).toBe(200);
    const impData = (await imp.json()) as { restored: { patient_image_blobs: number; patient_images: number } };
    expect(impData.restored.patient_images).toBe(1);
    expect(impData.restored.patient_image_blobs).toBe(1);

    // The bytes are real again and served by the app even though the provider
    // is still the bucket (a presigned bucket URL would 404 for this object).
    const blob = await rawBlobRow(key);
    expect(blob).not.toBeNull();
    const restored = blob!.data instanceof ArrayBuffer ? new Uint8Array(blob!.data) : Uint8Array.from(blob!.data as number[]);
    expect(restored).toEqual(imageBytes);

    const served = await app.request(`/api/image-file?key=${encodeURIComponent(key)}`, undefined, { DB: ctx.db });
    expect(served.status).toBe(200);
    expect(new Uint8Array(await served.arrayBuffer())).toEqual(imageBytes);

    const list = await app.request(`/api/patients/${pid}/images`, undefined, { DB: ctx.db });
    const { images } = (await list.json()) as { images: { file_key: string; url: string }[] };
    expect(images).toHaveLength(1);
    expect(images[0].file_key).toBe(key);
    expect(images[0].url).toContain("/api/image-file?key=");
  });

  it("keeps exporting when the bucket cannot serve a file", async () => {
    const pid = await seedPracticeData();
    await useBucketStorage();
    const key = `patients/${pid}/2026/10/unreachable.jpg`;
    await registerBucketImage(pid, key);

    vi.stubGlobal("fetch", async () => {
      throw new Error("bucket offline");
    });

    const payload = (await fetchExport()) as {
      tables: { patients: unknown[]; patient_images: { file_key: string }[] };
      image_files: unknown[];
    };
    // The unreadable object is skipped, but the backup itself is still valid.
    expect(payload.image_files).toHaveLength(0);
    expect(payload.tables.patients).toHaveLength(1);
    expect(payload.tables.patient_images).toHaveLength(1);
  });
});

describe("change-triggered auto-backup", () => {
  async function enableAutoBackup() {
    await app.request(
      "/api/backup/settings",
      { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ auto_backup_interval_minutes: 60 }) },
      { DB: ctx.db },
    );
  }

  it("records the data_change trigger on the snapshot when requested", async () => {
    await seedPracticeData();
    await enableAutoBackup();
    const res = await app.request(
      "/api/backup/auto",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ reason: "data_change" }) },
      { DB: ctx.db },
    );
    expect(res.status).toBe(201);
    const { snapshot } = (await res.json()) as { snapshot: { kind: string; trigger: string } };
    expect(snapshot.kind).toBe("auto");
    expect(snapshot.trigger).toBe("data_change");
  });

  it("defaults to the timer trigger for bodyless calls", async () => {
    await seedPracticeData();
    await app.request(
      "/api/backup/settings",
      { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ auto_backup_interval_minutes: 60 }) },
      { DB: ctx.db },
    );
    const res = await app.request("/api/backup/auto", { method: "POST" }, { DB: ctx.db });
    expect(res.status).toBe(201);
    const { snapshot } = (await res.json()) as { snapshot: { trigger: string } };
    expect(snapshot.trigger).toBe("timer");
  });

  it("change-triggered snapshots count toward the keep limit", async () => {
    await seedPracticeData();
    await app.request(
      "/api/backup/settings",
      { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ auto_backup_interval_minutes: 60, auto_backup_keep: 2 }) },
      { DB: ctx.db },
    );
    // One timer + three change snapshots — only the newest two survive.
    await app.request("/api/backup/auto", { method: "POST" }, { DB: ctx.db });
    for (let i = 0; i < 3; i++) {
      const res = await app.request(
        "/api/backup/auto",
        { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ reason: "data_change" }) },
        { DB: ctx.db },
      );
      expect(res.status).toBe(201);
    }
    const snaps = await app.request("/api/backup/snapshots", undefined, { DB: ctx.db });
    const data = (await snaps.json()) as { snapshots: { kind: string; trigger: string }[] };
    const autos = data.snapshots.filter((s) => s.kind === "auto");
    expect(autos.length).toBeLessThanOrEqual(2);
    expect(autos.every((s) => s.trigger === "data_change")).toBe(true);
  });
});

describe("import restores searchability", () => {
  it("search finds imported patients after import", async () => {
    await seedPracticeData();
    const original = await fetchExport();

    // Wipe + import (triggers re-index lazily).
    await ctx.db.prepare("DELETE FROM appointments").run();
    await ctx.db.prepare("DELETE FROM clinical_notes").run();
    await ctx.db.prepare("DELETE FROM patients").run();

    const imp = await app.request(
      "/api/backup/import",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(original),
      },
      { DB: ctx.db },
    );
    expect(imp.status).toBe(200);

    // The search-index backfill marker was cleared by the import, so the first
    // search must re-index and find the patient. FTS5 ranks by relevance with
    // arbitrary tie order (the name also appears in appointment bodies), so
    // assert on the patient hit rather than hits[0].
    const res = await app.request("/api/search?q=Tester", undefined, { DB: ctx.db });
    expect(res.status).toBe(200);
    const data = (await res.json()) as { hits: { entity_type: string; title: string }[] };
    expect(data.hits.length).toBeGreaterThanOrEqual(1);
    const patientHit = data.hits.find((h) => h.entity_type === "patients");
    expect(patientHit).toBeDefined();
    expect(patientHit!.title).toContain("Tester");
  });
});

// ── Whole-practice restore into a brand-new install ────────────────
// The unit-level round-trips above prove individual pieces. This exercises the
// exact user story: build a practice with patients, x-rays, a prescription, an
// invoice and a lab case, export it to a real file on disk, then import that
// file into a completely empty database and require every table row and every
// image byte to come back.

/** JSON with sorted keys, so row comparison ignores column order. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(rec).sort().map((k) => [k, canonical(rec[k])]));
  }
  return value;
}

/** Order-independent row digest — two DBs agree iff their digests agree. */
function rowDigests(rows: unknown[] | undefined): string[] {
  return (rows ?? []).map((r) => JSON.stringify(canonical(r))).sort();
}

describe("whole-practice restore into a fresh install", () => {
  it("keeps every row and every image byte through a file export → empty-database import", async () => {
    // 1. Build a realistic practice through the public API.
    const pid = await seedPracticeData();
    const xrayBytes = new Uint8Array(2048).map((_, i) => (i * 37 + 11) % 256); // realistic-size binary
    const panoBytes = new Uint8Array([255, 216, 255, 224, 0, 16, 74, 70, 73, 70, 0, 1]);
    const xray = await uploadImage(pid, xrayBytes);
    const pano = await uploadImage(pid, panoBytes);

    const chart = jsonRequest("POST", "/api/tooth-conditions", {
      patient_id: pid,
      tooth: "36",
      surface: "O",
      condition: "endo",
    });
    expect((await app.request(chart.path, chart.init, { DB: ctx.db })).status).toBe(201);

    const rxReq = jsonRequest("POST", "/api/prescriptions", {
      patient_id: pid,
      tooth: "36",
      diagnosis: "Irreversible pulpitis",
      advice: "Soft diet for 24 hours",
      items: [
        { drug_name: "Amoxicillin 500 mg", dosage: "1 capsule", frequency: "TID", duration: "5 days" },
        { drug_name: "Paracetamol 500 mg", dosage: "1 tablet", frequency: "PRN", duration: "3 days" },
      ],
    });
    const rxRes = await app.request(rxReq.path, rxReq.init, { DB: ctx.db });
    expect(rxRes.status).toBe(201);
    const rxId = ((await rxRes.json()) as { prescription: { id: number } }).prescription.id;

    const invReq = jsonRequest("POST", "/api/invoices", {
      patient_id: pid,
      status: "open",
      notes: "Root canal — instalment 1",
    });
    const invRes = await app.request(invReq.path, invReq.init, { DB: ctx.db });
    expect(invRes.status).toBe(201);
    const invId = ((await invRes.json()) as { invoice: { id: number } }).invoice.id;

    const itemsReq = jsonRequest("PUT", `/api/invoices/${invId}/items`, {
      items: [
        { description: "Root canal treatment — molar", quantity: 1, unit_price: 4200 },
        { description: "Periapical radiograph", quantity: 2, unit_price: 300 },
      ],
    });
    expect((await app.request(itemsReq.path, itemsReq.init, { DB: ctx.db })).status).toBe(200);

    const payReq = jsonRequest("POST", `/api/invoices/${invId}/payments`, {
      amount: 1000,
      method: "card",
      note: "Deposit",
    });
    expect((await app.request(payReq.path, payReq.init, { DB: ctx.db })).status).toBe(201);

    const labReq = jsonRequest("POST", "/api/lab-cases", {
      patient_id: pid,
      lab_name: "Precision Dental Lab",
      case_type: "Zirconia crown",
      tooth: "36",
      shade: "A2",
      fee: 4500,
      status: "in_lab",
      notes: "Match adjacent 37",
    });
    expect((await app.request(labReq.path, labReq.init, { DB: ctx.db })).status).toBe(201);

    // 2. Export to a real file — the same bytes the Export button downloads.
    const source = (await fetchExport()) as {
      tables: Record<string, unknown[]>;
      image_files: { file_key: string; mime_type: string; data_base64: string }[];
    };
    const dir = mkdtempSync(path.join(os.tmpdir(), "dental-backup-"));
    const file = path.join(dir, "practice-backup.json");
    writeFileSync(file, JSON.stringify(source), "utf8");

    const populated = [
      "settings",
      "operatories",
      "practitioners",
      "patients",
      "appointments",
      "clinical_notes",
      "patient_images",
      "patient_image_blobs",
      "tooth_conditions",
      "prescriptions",
      "prescription_items",
      "invoices",
      "invoice_items",
      "invoice_payments",
      "lab_cases",
    ];
    // Guard against a vacuous pass: the source must actually hold this data.
    for (const t of populated) expect(source.tables[t]?.length, `source ${t}`).toBeGreaterThan(0);
    expect(source.image_files).toHaveLength(2);

    // 3. Import that file into a database that has never seen this practice.
    const target = await createTestContext();
    try {
      // A brand-new install: schema applied, zero practice data.
      await target.resetDb();
      const install = await freshApp();
      // First request seeds this install's defaults, which the import replaces.
      await install.request("/api/health", undefined, { DB: target.db });

      const fileText = readFileSync(file, "utf8");
      expect(fileText.length).toBeGreaterThan(4000);
      const imp = await install.request(
        "/api/backup/import",
        { method: "POST", headers: { "Content-Type": "application/json" }, body: fileText },
        { DB: target.db },
      );
      const impText = await imp.text();
      expect(imp.status, impText).toBe(200);
      const impData = JSON.parse(impText) as { ok: boolean; restored: Record<string, number> };
      expect(impData.ok).toBe(true);
      expect(impData.restored.patient_image_blobs).toBe(2);
      expect(impData.restored.prescriptions).toBe(1);
      expect(impData.restored.prescription_items).toBe(2);
      expect(impData.restored.invoice_payments).toBe(1);

      // 4. Re-export from the fresh install and require an exact match, table
      //    by table. This covers columns, ids, FKs, timestamps and blob bytes.
      const reExport = await install.request("/api/backup/export", undefined, { DB: target.db });
      expect(reExport.status).toBe(200);
      const restored = (await reExport.json()) as typeof source;

      expect(Object.keys(restored.tables).sort()).toEqual([...BACKUP_TABLES].sort());
      for (const table of BACKUP_TABLES) {
        expect(rowDigests(restored.tables[table]), `restored ${table} rows`).toEqual(
          rowDigests(source.tables[table]),
        );
      }
      expect(restored.image_files).toEqual(source.image_files);

      // 5. The images are not just rows: the new install serves the real bytes.
      for (const [img, expected] of [
        [xray, xrayBytes],
        [pano, panoBytes],
      ] as const) {
        const served = await install.request(
          `/api/image-file?key=${encodeURIComponent(img.key)}`,
          undefined,
          { DB: target.db },
        );
        expect(served.status, `serving ${img.key}`).toBe(200);
        expect(new Uint8Array(await served.arrayBuffer()), `bytes for ${img.key}`).toEqual(expected);
      }

      const gallery = await install.request(`/api/patients/${pid}/images`, undefined, { DB: target.db });
      const { images } = (await gallery.json()) as { images: { file_key: string; url: string }[] };
      expect(images.map((i) => i.file_key).sort()).toEqual([xray.key, pano.key].sort());
      expect(images.every((i) => i.url.includes("/api/image-file?key="))).toBe(true);

      // 6. Relations still resolve after restore (not just raw rows).
      const rx = await install.request(`/api/prescriptions/${rxId}`, undefined, { DB: target.db });
      expect(rx.status).toBe(200);
      const rxData = (await rx.json()) as {
        prescription: { diagnosis: string; items: { drug_name: string }[] };
      };
      expect(rxData.prescription.diagnosis).toBe("Irreversible pulpitis");
      expect(rxData.prescription.items.map((i) => i.drug_name)).toEqual([
        "Amoxicillin 500 mg",
        "Paracetamol 500 mg",
      ]);

      const inv = await install.request(`/api/invoices/${invId}`, undefined, { DB: target.db });
      expect(inv.status).toBe(200);
      const invData = (await inv.json()) as {
        invoice: { total: number; amount_paid: number; balance: number; patient_last_name: string };
        items: { description: string }[];
        payments: { amount: number; method: string }[];
      };
      expect(invData.invoice.patient_last_name).toBe("Tester");
      expect(invData.invoice.total).toBe(4800);
      expect(invData.invoice.amount_paid).toBe(1000);
      expect(invData.invoice.balance).toBe(3800);
      expect(invData.items).toHaveLength(2);
      expect(invData.payments).toEqual([expect.objectContaining({ amount: 1000, method: "card" })]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await target.dispose();
    }
  });
});
