// Regression tests for "thank-you message sent twice, lead shows up twice".

process.env.TZ = "UTC";

import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb, migrate } from "../server/db.js";
import { createMailer } from "../server/lib/mailer.js";
import { createApp } from "../server/app.js";

// --- helpers ---------------------------------------------------------------

function freshDb() {
  const db = openDb(":memory:");
  migrate(db);
  return db;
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

async function postLead(baseUrl, body) {
  const res = await fetch(`${baseUrl}/api/leads`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

function leadBody(overrides = {}) {
  return {
    name: "Asha",
    email: "asha@example.com",
    phone: "9876543210",
    message: "Please call me back",
    team: "sales",
    submission_id: "sub-123",
    ...overrides,
  };
}

const countLeads = (db, submissionId) =>
  db
    .prepare("SELECT COUNT(*) AS n FROM leads WHERE submission_id = ?")
    .get(submissionId).n;

const countOutbox = (db) =>
  db.prepare("SELECT COUNT(*) AS n FROM outbox").get().n;

// ---------------------------------------------------------------------------
// 1. Sequential duplicate — same submission_id posted twice
// ---------------------------------------------------------------------------

test("sequential duplicate: same submission_id stores one lead and sends one email (FAILS today)", async () => {
  const db = freshDb();
  const mailer = createMailer(db, { delayMs: 5 });
  const app = createApp({ db, mailer });

  await withServer(app, async (baseUrl) => {
    const first = await postLead(
      baseUrl,
      leadBody({ submission_id: "sub-seq" }),
    );
    const second = await postLead(
      baseUrl,
      leadBody({ submission_id: "sub-seq" }),
    );

    // Don't over-specify the duplicate's response — it can be 200 (idempotent),
    // 201 (same payload), or 409 (conflict) once fixed. What matters is the
    // user-visible side effects below.
    assert.ok(first.status < 500 && second.status < 500);

    assert.equal(
      countLeads(db, "sub-seq"),
      1,
      "duplicate submission_id must not create a second lead row",
    );
    assert.equal(
      countOutbox(db),
      1,
      "duplicate submission_id must not send a second thank-you email",
    );
  });
});

// ---------------------------------------------------------------------------
// 2. Concurrent duplicate — the race the bug report explicitly describes
// ---------------------------------------------------------------------------

test("concurrent duplicate: two in-flight requests with same submission_id yield one lead and one email (FAILS today)", async () => {
  const db = freshDb();
  // 25ms is the production-like delay from createMailer's default — long
  // enough that both requests reach `await mailer.send()` before either
  // completes its INSERT, which is exactly the race.
  const mailer = createMailer(db, { delayMs: 25 });
  const app = createApp({ db, mailer });

  await withServer(app, async (baseUrl) => {
    const body = leadBody({ submission_id: "sub-race" });
    const [a, b] = await Promise.all([
      postLead(baseUrl, body),
      postLead(baseUrl, body),
    ]);

    assert.ok(a.status < 500 && b.status < 500);

    assert.equal(
      countLeads(db, "sub-race"),
      1,
      "concurrent requests with the same submission_id must not both insert — " +
        "an application-level check is not enough; a DB unique constraint is required",
    );
    assert.equal(
      countOutbox(db),
      1,
      "concurrent requests with the same submission_id must not both send mail",
    );
  });
});

// ---------------------------------------------------------------------------
// 3. Different submission_ids — control; must keep working
// ---------------------------------------------------------------------------

test("different submission_ids still create separate leads and emails (control — passes today)", async () => {
  const db = freshDb();
  const mailer = createMailer(db, { delayMs: 5 });
  const app = createApp({ db, mailer });

  await withServer(app, async (baseUrl) => {
    await postLead(baseUrl, leadBody({ submission_id: "sub-a" }));
    await postLead(baseUrl, leadBody({ submission_id: "sub-b" }));

    assert.equal(countLeads(db, "sub-a"), 1);
    assert.equal(countLeads(db, "sub-b"), 1);
    assert.equal(
      countOutbox(db),
      2,
      "two distinct submissions should send two emails",
    );
  });
});

// ---------------------------------------------------------------------------
// 4. Missing submission_id — SQLite UNIQUE must allow multiple NULLs
// ---------------------------------------------------------------------------

test("missing submission_id: multiple NULL rows are still allowed (control — passes today, must not regress)", async () => {
  const db = freshDb();
  const mailer = createMailer(db, { delayMs: 5 });
  const app = createApp({ db, mailer });

  await withServer(app, async (baseUrl) => {
    const { submission_id, ...noSub } = leadBody();
    // Two separate submissions with no submission_id (e.g. old clients).
    await postLead(baseUrl, noSub);
    await postLead(baseUrl, { ...noSub, email: "other@example.com" });

    const { n } = db
      .prepare("SELECT COUNT(*) AS n FROM leads WHERE submission_id IS NULL")
      .get();
    assert.equal(
      n,
      2,
      "a UNIQUE constraint on submission_id must still permit multiple NULLs — " +
        "SQLite allows this by default, but a NOT NULL migration or a full " +
        "non-partial constraint might break it",
    );
    assert.equal(countOutbox(db), 2);
  });
});
