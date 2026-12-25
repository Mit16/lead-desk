// Regression tests for the /api/stats "leadsToday" counter bugs.
//
// THE BUGS
// --------
// 1. `leadsToday` is a plain `let` inside createApp(). On Lambda each
//    instance gets its own copy, so a cold start always reports 0 even
//    when the DB already has leads from today.
// 2. `counterDay = clock().toDateString()` is SERVER-LOCAL time. On a
//    TZ=UTC server (the default even in Mumbai) the "day" changes at
//    05:30 IST instead of 00:00 IST.
// 3. GET /api/stats never re-checks the day, so it returns yesterday's
//    count until a new lead happens to arrive.
//
// Tests encode the CORRECT behavior. They fail today and pass after the
// fix (typically: compute the count from the DB by IST day range, using
// the injected clock, on every /api/stats call).
//
// The TZ=UTC pin below makes the bug reproducible even on an IST laptop.

process.env.TZ = "UTC";

import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb, migrate } from "../server/db.js";
import { createApp } from "../server/app.js";

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

function freshDb() {
  const db = openDb(":memory:");
  migrate(db);
  return db;
}

function fakeMailer() {
  return { send: async () => {} };
}

// Convert an IST wall-clock time to a UTC ISO string.
function ist(y, mo, d, h = 0, mi = 0, s = 0, ms = 0) {
  return new Date(
    Date.UTC(y, mo - 1, d, h, mi, s, ms) - IST_OFFSET_MS,
  ).toISOString();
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

async function postLead(baseUrl, name) {
  const res = await fetch(`${baseUrl}/api/leads`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name,
      email: `${name}@test.example`,
      message: "hi",
    }),
  });
  if (!res.ok) throw new Error(`POST /api/leads failed: ${res.status}`);
  return res.json();
}

async function getStats(baseUrl) {
  const res = await fetch(`${baseUrl}/api/stats`);
  return res.json();
}

// ---------------------------------------------------------------------------
// 0. Sanity — make sure the TZ pin took effect
// ---------------------------------------------------------------------------

test("sanity: test process runs under TZ=UTC", () => {
  assert.equal(
    new Date().getTimezoneOffset(),
    0,
    "TZ=UTC did not take effect — the bug will not reproduce on an IST machine.",
  );
});

// ---------------------------------------------------------------------------
// 1. Bug 1 — cold start loses the in-memory counter
// ---------------------------------------------------------------------------

test("cold start: new app instance still reports leads created today", async () => {
  const db = freshDb();
  const clock = () => new Date("2026-03-10T12:00:00.000+05:30"); // noon IST

  // Lambda instance 1: receives a lead and then goes away.
  const app1 = createApp({ db, mailer: fakeMailer(), clock });
  await withServer(app1, async (baseUrl) => {
    await postLead(baseUrl, "A");
    db.prepare("UPDATE leads SET created_at = ? WHERE name = ?").run(
      ist(2026, 3, 10, 12, 0, 0, 0),
      "A",
    );
  });

  // Lambda instance 2 (cold start): fresh in-memory state.
  const app2 = createApp({ db, mailer: fakeMailer(), clock });
  await withServer(app2, async (baseUrl) => {
    const stats = await getStats(baseUrl);
    assert.equal(
      stats.leadsToday,
      1,
      "cold start (new app instance) must still report today's leads from DB.",
    );
  });
});

// ---------------------------------------------------------------------------
// 2. Bugs 2 + 3 — day boundary is UTC midnight, and stats never re-checks
// ---------------------------------------------------------------------------

test("day rollover: count resets at IST midnight, not UTC midnight", async () => {
  const db = freshDb();
  let current = new Date("2026-03-10T10:00:00.000+05:30"); // 10 AM IST Mar 10
  const app = createApp({ db, mailer: fakeMailer(), clock: () => current });

  await withServer(app, async (baseUrl) => {
    // Post a lead and pin its created_at to the fake clock.
    await postLead(baseUrl, "A");
    db.prepare("UPDATE leads SET created_at = ? WHERE name = ?").run(
      ist(2026, 3, 10, 10, 0, 0, 0),
      "A",
    );

    let stats = await getStats(baseUrl);
    assert.equal(stats.leadsToday, 1, "before rollover: 1 lead today.");

    // Advance across IST midnight: 00:10 IST Mar 11 = 18:40 UTC Mar 10.
    // Under TZ=UTC, toDateString() is still "Tue Mar 10 2026" — the buggy
    // code does not see a new day and returns the stale count.
    current = new Date("2026-03-11T00:10:00.000+05:30");

    // No new lead posted — just poll stats.
    stats = await getStats(baseUrl);
    assert.equal(
      stats.leadsToday,
      0,
      "at IST midnight, count must reset to 0 even without a new lead.",
    );
  });
});
