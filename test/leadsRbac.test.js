// The TZ pin is included only so this file behaves identically to the
// other regression suites; the RBAC bugs are not TZ-dependent.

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

function seedLead(db, { name, team, ownerId = null }) {
  return Number(
    db
      .prepare(
        "INSERT INTO leads (name, email, message, team, owner_id) VALUES (?, ?, ?, ?, ?)",
      )
      .run(name, `${name}@test.example`, "msg", team, ownerId).lastInsertRowid,
  );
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

async function getLeads(baseUrl, userId) {
  const res = await fetch(`${baseUrl}/api/leads`, {
    headers: { "x-user-id": String(userId) },
  });
  if (!res.ok)
    throw new Error(`GET /api/leads ${res.status}: ${await res.text()}`);
  return res.json();
}

async function getLeadById(baseUrl, userId, leadId) {
  return fetch(`${baseUrl}/api/leads/${leadId}`, {
    headers: { "x-user-id": String(userId) },
  });
}

// Fixture: 1 admin, 1 sales manager, 1 accounts manager, 1 sales member,
// 1 accounts member; and leads split across both teams.
function seedFixture() {
  const db = freshDb();
  seedUser(db, { id: 1, name: "Admin", role: "admin", team: "sales" });
  seedUser(db, { id: 2, name: "SalesMgr", role: "manager", team: "sales" });
  seedUser(db, { id: 3, name: "AcctMgr", role: "manager", team: "accounts" });
  seedUser(db, { id: 4, name: "SalesMem", role: "member", team: "sales" });
  seedUser(db, { id: 5, name: "AcctMem", role: "member", team: "accounts" });

  const salesLeadId = seedLead(db, { name: "S1", team: "sales", ownerId: 2 });
  seedLead(db, { name: "S2", team: "sales", ownerId: 4 });
  const acctLeadId = seedLead(db, { name: "A1", team: "accounts", ownerId: 3 });
  seedLead(db, { name: "A2", team: "accounts", ownerId: 5 });

  return { db, salesLeadId, acctLeadId };
}

// ---------------------------------------------------------------------------
// 1. GET /api/leads — a manager must only see leads in their own team
// ---------------------------------------------------------------------------

test("GET /api/leads: sales manager sees only sales leads (FAILS today)", async () => {
  const { db } = seedFixture();
  const app = createApp({ db, mailer: fakeMailer() });

  await withServer(app, async (baseUrl) => {
    const leads = await getLeads(baseUrl, 2); // SalesMgr
    assert.deepEqual(
      leads.map((l) => l.name).sort(),
      ["S1", "S2"],
      "sales manager must only see sales-team leads, not accounts ones",
    );
  });
});

test("GET /api/leads: accounts manager sees only accounts leads (FAILS today)", async () => {
  const { db } = seedFixture();
  const app = createApp({ db, mailer: fakeMailer() });

  await withServer(app, async (baseUrl) => {
    const leads = await getLeads(baseUrl, 3); // AcctMgr
    assert.deepEqual(
      leads.map((l) => l.name).sort(),
      ["A1", "A2"],
      "accounts manager must only see accounts-team leads",
    );
  });
});

// ---------------------------------------------------------------------------
// 2. GET /api/leads — admin keeps full visibility
// ---------------------------------------------------------------------------

test("GET /api/leads: admin still sees every lead (control — passes today)", async () => {
  const { db } = seedFixture();
  const app = createApp({ db, mailer: fakeMailer() });

  await withServer(app, async (baseUrl) => {
    const leads = await getLeads(baseUrl, 1); // Admin
    assert.deepEqual(
      leads.map((l) => l.name).sort(),
      ["A1", "A2", "S1", "S2"],
      "admin must see all leads regardless of team",
    );
  });
});

// ---------------------------------------------------------------------------
// 3. GET /api/leads/:id — the by-id endpoint must enforce the same scope
// ---------------------------------------------------------------------------

test("GET /api/leads/:id: sales manager gets 404/403 for an accounts lead (FAILS today)", async () => {
  const { db, acctLeadId } = seedFixture();
  const app = createApp({ db, mailer: fakeMailer() });

  await withServer(app, async (baseUrl) => {
    const res = await getLeadById(baseUrl, 2, acctLeadId); // SalesMgr, accounts lead
    assert.ok(
      res.status === 403 || res.status === 404,
      `expected 403 or 404 for an out-of-scope lead, got ${res.status}`,
    );
  });
});

test("GET /api/leads/:id: sales manager can still open a sales lead (control — passes today)", async () => {
  const { db, salesLeadId } = seedFixture();
  const app = createApp({ db, mailer: fakeMailer() });

  await withServer(app, async (baseUrl) => {
    const res = await getLeadById(baseUrl, 2, salesLeadId);
    assert.equal(res.status, 200, "in-scope lead must still be readable");
  });
});

test("GET /api/leads/:id: admin can open any lead (control — passes today)", async () => {
  const { db, acctLeadId } = seedFixture();
  const app = createApp({ db, mailer: fakeMailer() });

  await withServer(app, async (baseUrl) => {
    const res = await getLeadById(baseUrl, 1, acctLeadId);
    assert.equal(res.status, 200, "admin must be able to open any lead");
  });
});
