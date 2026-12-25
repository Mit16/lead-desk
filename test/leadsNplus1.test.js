// Regression tests for the N+1 query bug in GET /api/leads.
//
// THE BUG
// -------
// GET /api/leads first queries the leads list (1 query), then loops over
// every lead and issues TWO more queries per lead — one for the owner's
// name and one for the notes count. With 400 leads that is ~800 extra
// queries and the list takes several seconds to load.
//
// THE FIX
// -------
// Replace the loop with one SQL query (LEFT JOIN users + LEFT JOIN notes
// with GROUP BY, or a scalar subquery for the note count). The endpoint
// should run a constant number of queries regardless of how many leads
// are returned.
//
// Tests encode the CORRECT behavior: they fail today (query count scales
// with N) and pass once the fix lands. The query-counting helper counts
// calls to db.prepare(), which is enough to catch the bug because the
// current code prepares two brand-new statements inside the per-lead loop.

process.env.TZ = "UTC";

import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb, migrate } from "../server/db.js";
import { createApp } from "../server/app.js";

// --- helpers ---------------------------------------------------------------

function freshDb() {
  const db = openDb(":memory:");
  migrate(db);
  return db;
}

function fakeMailer() {
  return { send: async () => {} };
}

function seedUser(db, { id, name, role, team }) {
  db.prepare(
    "INSERT INTO users (id, name, email, role, team) VALUES (?, ?, ?, ?, ?)",
  ).run(id, name, `${name.toLowerCase()}${id}@test.example`, role, team);
}

function seedLead(db, { name, ownerId = null, noteCount = 0 }) {
  const { lastInsertRowid } = db
    .prepare(
      "INSERT INTO leads (name, email, message, team, owner_id) VALUES (?, ?, ?, ?, ?)",
    )
    .run(name, `${name}@test.example`, "msg", "sales", ownerId);
  const leadId = Number(lastInsertRowid);
  for (let i = 0; i < noteCount; i++) {
    db.prepare(
      "INSERT INTO notes (lead_id, author_id, body, content, created_at) VALUES (?, ?, ?, ?, ?)",
    ).run(leadId, 1, `note ${i}`, `note ${i}`, new Date().toISOString());
  }
  return leadId;
}

// Count every SQL statement prepared against the DB. The buggy route
// prepares 2N + 2 statements for N leads (auth + list + N owners + N notes);
// a proper fix prepares a constant number (≤ 3).
function instrumentDb(db) {
  let queries = 0;
  const origPrepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    queries += 1;
    return origPrepare(sql);
  };
  return {
    getQueries: () => queries,
    reset: () => {
      queries = 0;
    },
  };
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

async function getLeads(baseUrl, userId = 1) {
  const res = await fetch(`${baseUrl}/api/leads`, {
    headers: { "x-user-id": String(userId) },
  });
  if (!res.ok) {
    throw new Error(`GET /api/leads ${res.status}: ${await res.text()}`);
  }
  return res.json();
}

// ---------------------------------------------------------------------------
// 1. N+1 — query count must be constant regardless of how many leads exist
// ---------------------------------------------------------------------------

test("N+1: query count stays small for 50 leads (currently 102)", async () => {
  const db = freshDb();
  seedUser(db, { id: 1, name: "Admin", role: "admin", team: "sales" });
  seedUser(db, { id: 2, name: "Mgr", role: "manager", team: "sales" });

  const N = 50;
  for (let i = 0; i < N; i++) {
    seedLead(db, { name: `L${i}`, ownerId: 2, noteCount: i % 3 });
  }

  const counter = instrumentDb(db);
  const app = createApp({ db, mailer: fakeMailer() });

  await withServer(app, async (baseUrl) => {
    counter.reset();
    const leads = await getLeads(baseUrl, 1);
    assert.equal(leads.length, N);
    assert.ok(
      counter.getQueries() <= 5,
      `expected <= 5 SQL statements for ${N} leads, got ${counter.getQueries()} — N+1 not fixed`,
    );
  });
});

test("N+1: query count does not grow between 2 leads and 20 leads", async () => {
  async function measure(n) {
    const db = freshDb();
    seedUser(db, { id: 1, name: "Admin", role: "admin", team: "sales" });
    seedUser(db, { id: 2, name: "Mgr", role: "manager", team: "sales" });
    for (let i = 0; i < n; i++) {
      seedLead(db, { name: `L${i}`, ownerId: 2, noteCount: 1 });
    }
    const counter = instrumentDb(db);
    const app = createApp({ db, mailer: fakeMailer() });
    let count = 0;
    await withServer(app, async (baseUrl) => {
      counter.reset();
      await getLeads(baseUrl, 1);
      count = counter.getQueries();
    });
    return count;
  }

  const small = await measure(2);
  const large = await measure(20);
  assert.ok(
    large <= small + 5,
    `queries grew from ${small} (2 leads) to ${large} (20 leads) — N+1`,
  );
});

// ---------------------------------------------------------------------------
// 2. Correctness — the fix must keep the same response shape
// ---------------------------------------------------------------------------

test("correctness: owner_name and notes_count are still computed correctly", async () => {
  const db = freshDb();
  seedUser(db, { id: 1, name: "Admin", role: "admin", team: "sales" });
  seedUser(db, { id: 2, name: "Ravi", role: "manager", team: "sales" });

  seedLead(db, { name: "WithOwner", ownerId: 2, noteCount: 3 });
  seedLead(db, { name: "NoOwner", ownerId: null, noteCount: 0 });
  seedLead(db, { name: "NoNotes", ownerId: 2, noteCount: 0 });

  const app = createApp({ db, mailer: fakeMailer() });

  await withServer(app, async (baseUrl) => {
    const leads = await getLeads(baseUrl, 1);
    const byName = Object.fromEntries(leads.map((l) => [l.name, l]));

    assert.equal(byName.WithOwner.owner_name, "Ravi");
    assert.equal(byName.WithOwner.notes_count, 3);
    assert.equal(typeof byName.WithOwner.notes_count, "number");

    assert.equal(byName.NoOwner.owner_name, null);
    assert.equal(byName.NoOwner.notes_count, 0);

    assert.equal(byName.NoNotes.owner_name, "Ravi");
    assert.equal(byName.NoNotes.notes_count, 0);
  });
});
