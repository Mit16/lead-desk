// Regression tests for "notes on every lead show up empty" after migration 003.

process.env.TZ = "UTC";

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, copyFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { openDb, migrate } from "../server/db.js";
import { createApp } from "../server/app.js";

// --- helpers ---------------------------------------------------------------

const HERE = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = join(HERE, "../server/migrations");
const SEED_PATH = join(HERE, "../server/seed.js");

// Copy migrations numbered <= `max` into a fresh temp dir, so we can
// construct a pre-003 database without mutating the real migrations folder.
function migrationsUpTo(max) {
  const dir = mkdtempSync(join(tmpdir(), "mig-"));
  for (const f of readdirSync(MIGRATIONS_DIR)) {
    if (!f.endsWith(".sql")) continue;
    const num = parseInt(f.split("_")[0], 10);
    if (Number.isFinite(num) && num <= max) {
      copyFileSync(join(MIGRATIONS_DIR, f), join(dir, f));
    }
  }
  return dir;
}

function runSeed(dbPath) {
  execFileSync(process.execPath, [SEED_PATH], {
    env: { ...process.env, DB_PATH: dbPath },
    encoding: "utf8",
  });
}

async function withServer(app, fn) {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, "127.0.0.1", async () => {
      const { port } = server.address();
      try {
        const result = await fn(`http://127.0.0.1:${port}`);
        server.close(() => resolve(result));
      } catch (err) {
        server.close(() => reject(err));
      }
    });
  });
}

// ---------------------------------------------------------------------------
// 1. Migration 003 must backfill content from body on pre-existing notes
// ---------------------------------------------------------------------------

test("migration 003 backfills notes.content from notes.body", () => {
  const partial = migrationsUpTo(2); // 001 + 002 only (content col absent)
  try {
    const db = openDb(":memory:");
    migrate(db, partial);

    // Pre-003 data: user, lead, and a note with `body` populated but no
    // `content` column yet.
    db.prepare(
      "INSERT INTO users (id, name, email, role, team) VALUES (1, 'U', 'u@x.com', 'admin', 'sales')",
    ).run();
    db.prepare(
      "INSERT INTO leads (name, email, message, team) VALUES ('L', 'l@x.com', 'hi', 'sales')",
    ).run();
    db.prepare(
      "INSERT INTO notes (lead_id, author_id, body) VALUES (1, 1, 'the note text')",
    ).run();

    // Apply 003 (and anything newer) using the real migrations dir.
    migrate(db);

    const { content } = db
      .prepare("SELECT content FROM notes WHERE id = 1")
      .get();
    assert.equal(
      content,
      "the note text",
      "migration 003 must copy body into content for pre-existing notes — " +
        "the current `WHERE content IS NOT NULL` matches nothing after ADD COLUMN, " +
        "so content stays NULL and notes render empty",
    );
  } finally {
    rmSync(partial, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. Seed must write content too (otherwise seeded notes stay empty)
// ---------------------------------------------------------------------------

test("seed populates notes.content alongside notes.body", () => {
  const dir = mkdtempSync(join(tmpdir(), "seed-"));
  const dbPath = join(dir, "test.db");
  try {
    runSeed(dbPath);

    const db = openDb(dbPath);
    const notes = db.prepare("SELECT body, content FROM notes").all();
    assert.ok(notes.length > 0, "seed should have created at least one note");

    const empty = notes.filter((n) => !n.content || n.content.length === 0);
    assert.equal(
      empty.length,
      0,
      `seed inserted ${empty.length}/${notes.length} notes without content — ` +
        "seed.js must set content (e.g. content = body) or notes will render empty",
    );

    for (const n of notes) {
      assert.equal(
        n.content,
        n.body,
        "seeded note content should match its body",
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. End-to-end: API returns notes with non-empty text
// ---------------------------------------------------------------------------

test("GET /api/leads/:id returns notes with non-empty text after seed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "seed-"));
  const dbPath = join(dir, "test.db");
  try {
    runSeed(dbPath);
    const db = openDb(dbPath);

    // Find a lead that actually has notes.
    const row = db.prepare("SELECT lead_id FROM notes LIMIT 1").get();
    assert.ok(row, "seed should have created at least one note");

    const app = createApp({ db, mailer: { send: async () => {} } });

    await withServer(app, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/leads/${row.lead_id}`, {
        headers: { "x-user-id": "1" }, // admin sees all
      });
      assert.equal(res.status, 200);
      const body = await res.json();

      assert.ok(body.notes.length > 0, "lead should have notes");
      const empty = body.notes.filter((n) => !n.text || n.text.length === 0);
      assert.equal(
        empty.length,
        0,
        `API returned ${empty.length}/${body.notes.length} notes with empty text — ` +
          "the SELECT reads notes.content AS text, so content must be populated",
      );
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
