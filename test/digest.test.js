// Regression tests for the IST midnight bug in digestWindow / runDigest.
//
// THE BUG: `new Date(`${ymd}T00:00:00`)` has no timezone offset, so it is
// parsed as SERVER LOCAL time. On TZ=UTC (the default even in Mumbai) this
// makes `start` = 10 Mar 05:30 IST instead of 00:00 IST, dropping every lead
// created between 00:00 and 05:29 IST. `end` is correct because it has +05:30.
//
// Fix: build `start` with an explicit offset, e.g.
//   new Date(`${ymd}T00:00:00.000+05:30`)
// When fixed, every test below passes.
//
// The TZ=UTC pin below makes the bug reproducible even on an IST laptop.

process.env.TZ = "UTC";

import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb, migrate } from "../server/db.js";
import { digestWindow, runDigest } from "../server/lib/digest.js";

// --- helpers ---------------------------------------------------------------

function freshDb() {
  const db = openDb(":memory:");
  migrate(db);
  return db;
}

function insertLead(db, { createdAt, name }) {
  return Number(
    db
      .prepare(
        "INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(name, `${name}@test.example`, "Hi", "sales", createdAt)
      .lastInsertRowid,
  );
}

function fakeMailer() {
  const sent = [];
  return {
    sent,
    send: async (msg) => {
      sent.push(msg);
    },
  };
}

// Convert an IST wall-clock time to a UTC ISO string.
function ist(y, mo, d, h = 0, mi = 0, s = 0, ms = 0) {
  return new Date(
    Date.UTC(y, mo - 1, d, h, mi, s, ms) - 5.5 * 3600 * 1000,
  ).toISOString();
}

// 9:00 AM IST on 11 Mar 2026 = 03:30 UTC; target day = 10 Mar 2026 IST.
const RUN_AT = new Date("2026-03-11T03:30:00.000Z");

// --- 0. Guard: make sure TZ=UTC actually took effect -----------------------

test("test process is running under TZ=UTC so the bug is reproducible", () => {
  assert.equal(
    new Date().getTimezoneOffset(),
    0,
    "TZ=UTC did not take effect — the bug will not reproduce on an IST machine.",
  );
});

// --- 1. digestWindow — the actual bug --------------------------------------

test("digestWindow start is 10 Mar 00:00 IST, not 05:30 IST", () => {
  const { start } = digestWindow(RUN_AT);
  assert.equal(
    start.toISOString(),
    "2026-03-09T18:30:00.000Z",
    "start must be 10 Mar 00:00 IST — the missing +05:30 lets server TZ leak into the start timestamp.",
  );
});

test("digestWindow end is 10 Mar 23:59:59.999 IST", () => {
  const { end } = digestWindow(RUN_AT);
  assert.equal(
    end.toISOString(),
    "2026-03-10T18:29:59.999Z",
    "end must be 10 Mar 23:59:59.999 IST.",
  );
});

test("digestWindow spans a full 24h IST day (not 18.5h)", () => {
  const { start, end } = digestWindow(RUN_AT);
  const lengthMs = end.getTime() - start.getTime();
  assert.equal(
    lengthMs,
    24 * 3600 * 1000 - 1,
    `window is ${(lengthMs / 3_600_000).toFixed(4)}h, expected 24h — anything shorter drops leads from the IST day.`,
  );
});

// --- 2. The 00:00–05:29 IST belt -------------------------------------------

test("every lead in the 00:00–05:29 IST belt is included in the digest", async () => {
  const db = freshDb();
  const { send } = fakeMailer();
  const belt = [
    ist(2026, 3, 10, 0, 0, 0, 0),
    ist(2026, 3, 10, 1, 0, 0, 0),
    ist(2026, 3, 10, 2, 0, 0, 0),
    ist(2026, 3, 10, 3, 0, 0, 0),
    ist(2026, 3, 10, 4, 0, 0, 0),
    ist(2026, 3, 10, 5, 0, 0, 0),
    ist(2026, 3, 10, 5, 29, 59, 999),
  ];
  belt.forEach((createdAt, i) =>
    insertLead(db, { createdAt, name: `belt-${i}` }),
  );

  const res = await runDigest(db, { send }, RUN_AT);
  assert.equal(
    res.count,
    belt.length,
    "every lead created in the 00:00–05:29 IST belt must be included in the digest.",
  );
});

test("all 24 hourly leads of the IST day are included", async () => {
  const db = freshDb();
  const { send } = fakeMailer();
  for (let h = 0; h < 24; h++) {
    insertLead(db, { createdAt: ist(2026, 3, 10, h, 0, 0, 0), name: `h-${h}` });
  }

  const res = await runDigest(db, { send }, RUN_AT);
  assert.equal(
    res.count,
    24,
    "all 24 hourly leads of the IST day must be included in the digest.",
  );
});

// --- 3. Exact window boundaries --------------------------------------------

test("window includes exactly the IST day (both edges inclusive, neighbours excluded)", async () => {
  const db = freshDb();
  const { send } = fakeMailer();
  insertLead(db, {
    createdAt: ist(2026, 3, 9, 23, 59, 59, 999),
    name: "before",
  });
  insertLead(db, { createdAt: ist(2026, 3, 10, 0, 0, 0, 0), name: "start" });
  insertLead(db, { createdAt: ist(2026, 3, 10, 23, 59, 59, 999), name: "end" });
  insertLead(db, { createdAt: ist(2026, 3, 11, 0, 0, 0, 0), name: "after" });

  const res = await runDigest(db, { send }, RUN_AT);
  assert.deepEqual(
    res.leads.map((l) => l.name).sort(),
    ["end", "start"],
    "window must include both edges of the IST day and exclude both neighbours.",
  );
});
