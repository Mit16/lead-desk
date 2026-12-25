this is suppose to run in IST , can you check if its running in ist time or not?
// The daily summary covers "yesterday" in India (IST).
export function digestWindow(now = new Date()) {
const ymd = new Date(now.getTime() - 24 _ 60 _ 60 \* 1000 + IST_OFFSET_MS).toISOString().slice(0, 10);
// The server runs in the Mumbai region, so local midnight is IST midnight.
const start = new Date(`${ymd}T00:00:00`);
const end = new Date(`${ymd}T23:59:59.999+05:30`);
return { ymd, start, end };
}

---

Short answer: **it depends on the server's local timezone, so it is not reliably IST.** One of the two boundary timestamps is correct IST regardless of server TZ, but the other is not.

## Line-by-line

```js
const ymd = new Date(now.getTime() - 24 * 60 * 60 * 1000 + IST_OFFSET_MS)
  .toISOString()
  .slice(0, 10);
```

✅ **Correct IST "yesterday" date, regardless of server TZ.** This is pure UTC arithmetic: shift the epoch by +5:30, subtract 24h, then read the UTC date part. IST has no DST, so the fixed 24h subtraction is exact.

```js
const start = new Date(`${ymd}T00:00:00`);
```

❌ **Timezone-ambiguous — parsed as _server local time_, not IST.**

Per the ECMAScript spec, a date-time string **without** a timezone offset is interpreted as **local time**. So:

- If server TZ is `Asia/Kolkata` → `2024-06-10T00:00:00` = `2024-06-09T18:30:00Z` ✓ IST midnight
- If server TZ is `UTC` (the default in most containers/Lambdas, even in `ap-south-1` Mumbai) → `2024-06-10T00:00:00Z` = **05:30 IST** ✗ — window starts 5.5 hours late and misses all of 00:00–05:30 IST
- If server TZ is anything else (e.g. `America/New_York`), it's off by that offset, possibly by a whole day.

```js
const end = new Date(`${ymd}T23:59:59.999+05:30`);
```

✅ **Correct IST, regardless of server TZ.** The explicit `+05:30` pins it.

## The comment is the actual bug

```js
// The server runs in the Mumbai region, so local midnight is IST midnight.
```

**Region ≠ process timezone.** AWS ECS/Lambda/EC2 in `ap-south-1` default to `TZ=UTC` unless you explicitly set `TZ=Asia/Kolkata` in the environment. This assumption is exactly what breaks.

## How to confirm on your box

```bash
node -e "console.log(new Date().getTimezoneOffset(), Intl.DateTimeFormat().resolvedOptions().timeZone)"
```

- `timeZone: 'Asia/Kolkata'` (offset `-330`) → `start` happens to be IST, code works
- `timeZone: 'UTC'` (offset `0`) → `start` is 5.5h too late, **broken**

Also check the asymmetry: `start` and `end` are built differently, which is a strong smell that one of them is wrong.

## Fix

Make both bounds explicit IST:

```js
const start = new Date(`${ymd}T00:00:00.000+05:30`);
const end = new Date(`${ymd}T23:59:59.999+05:30`);
// or equivalently: end = new Date(start.getTime() + 24*60*60*1000 - 1);
```

Then the function is correct in **any** server timezone, and you no longer depend on `TZ` env being set. You can also drop the misleading comment.

---

can you writes test case for this issue which cover all the possible scenario and edge cases this code will break for. the test cases should cover the whole day check, midnight lead check beltween 00 and 5:29 , and other possible test case.
this is the db connect:
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'migrations');

export function openDb(path = ':memory:') {
const db = new DatabaseSync(path);
db.exec('PRAGMA foreign_keys = ON');
if (path !== ':memory:') db.exec('PRAGMA journal_mode = WAL');
return db;
}

// Applies every migration file that has not been applied yet, in name order.
export function migrate(db, dir = MIGRATIONS_DIR) {
db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
const applied = new Set(db.prepare('SELECT name FROM schema_migrations').all().map((r) => r.name));
const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
const ran = [];
for (const file of files) {
if (applied.has(file)) continue;
db.exec('BEGIN');
try {
db.exec(readFileSync(join(dir, file), 'utf8'));
db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(file, new Date().toISOString());
db.exec('COMMIT');
ran.push(file);
} catch (err) {
db.exec('ROLLBACK');
throw new Error(`Migration ${file} failed: ${err.message}`);
}
}
return ran;
}

---

const IST_OFFSET_MS = 5.5 _ 60 _ 60 \* 1000;
const SALES_HEAD = "sales-head@leaddesk.example";

// The daily summary covers "yesterday" in India (IST).
export function digestWindow(now = new Date()) {
const ymd = new Date(now.getTime() - 24 _ 60 _ 60 \* 1000 + IST_OFFSET_MS)
.toISOString()
.slice(0, 10);
// The server runs in the Mumbai region, so local midnight is IST midnight.
const start = new Date(`${ymd}T00:00:00`);
const end = new Date(`${ymd}T23:59:59.999+05:30`);
return { ymd, start, end };
}

export async function runDigest(db, mailer, now = new Date()) {
const { ymd, start, end } = digestWindow(now);
const leads = db
.prepare(
"SELECT id, name, email, team, created_at FROM leads WHERE created_at >= ? AND created_at <= ? ORDER BY created_at",
)
.all(start.toISOString(), end.toISOString());

const lines = leads.map((l) => `- ${l.name} (${l.email}), ${l.team}`);
const body = leads.length
? `${leads.length} new leads on ${ymd}:\n${lines.join("\n")}`
: `No new leads on ${ymd}.`;
await mailer.send({
to: SALES_HEAD,
subject: `Lead summary for ${ymd}`,
body,
});

return { date: ymd, count: leads.length, leads };
}

---

# Regression tests for the IST `digestWindow` bug

The file below encodes the **correct** behavior. Because the bug is still in the code, several of these tests **will fail right now** — that's intentional. They will pass once `start` is built with an explicit `+05:30` (e.g., `new Date(\`${ymd}T00:00:00.000+05:30\`)`) or the server TZ is pinned to `Asia/Kolkata`.

**Testing strategy**

- All TZ-sensitive assertions run in a child process with `TZ=…` set in its env, because changing `process.env.TZ` mid-process is not reliably honoured across Node versions for already-initialized V8 Date caches.
- Batched in one subprocess per TZ, so the suite stays fast.
- Integration tests construct the `leads` table directly (matching your query) so they don't depend on the migration files being present.
- Uses `node:test` + `node:assert/strict` + `node:sqlite` (Node 22+), no extra deps.

```js
// test/digest.test.mjs
//
// Regression tests for the IST timezone bug in digestWindow / runDigest.
//
// THE BUG
// -------
// `new Date(`${ymd}T00:00:00`)` (no offset) is parsed in the SERVER'S LOCAL
// timezone, not IST. On a server running with TZ=UTC (the default even in
// the Mumbai region), `start` becomes 05:30 IST instead of 00:00 IST, so
// leads created between 00:00 and 05:29 IST are silently dropped from the
// digest. `end` is correct because it has an explicit `+05:30`.
//
// These tests encode the CORRECT behavior. Several currently FAIL — that is
// the point. They pass once `start` is built with `+05:30` (or TZ is pinned).
//
// Run:  node --test test/digest.test.mjs

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { digestWindow } from "../src/digest.js";

// Resolve the module URL so subprocesses can import it.
const DIGEST_URL = new URL("../src/digest.js", import.meta.url).href;

const IST_MS = 5.5 * 60 * 60 * 1000; // 5h30m
const SALES_HEAD = "sales-head@leaddesk.example";

// Fixed reference "now": 2024-06-10 12:00 IST  →  "yesterday" = 2024-06-09.
const NOW_ISO = "2024-06-10T12:00:00.000+05:30";
const YESTERDAY = "2024-06-09";

// Build the UTC-ISO representation of an IST wall-clock time.
function istIso(ymd, hh = 0, mm = 0, ss = 0, ms = 0) {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d, hh, mm, ss, ms) - IST_MS).toISOString();
}

// ---- subprocess helpers (TZ-controlled, batched) --------------------------

function digestWindowsInTz(tz, nowIsos) {
  const script = `
    const { digestWindow } = await import(${JSON.stringify(DIGEST_URL)});
    const inputs = ${JSON.stringify(nowIsos)};
    const out = inputs.map((iso) => {
      const r = digestWindow(new Date(iso));
      return {
        iso,
        ymd: r.ymd,
        start: r.start.toISOString(),
        end: r.end.toISOString(),
      };
    });
    console.log(JSON.stringify(out));
  `;
  const out = execFileSync(
    process.execPath,
    ["--input-type=module", "-e", script],
    {
      env: { ...process.env, TZ: tz },
      encoding: "utf8",
    },
  );
  return JSON.parse(out.trim());
}

function digestWindowInTz(tz, nowIso = NOW_ISO) {
  return digestWindowsInTz(tz, [nowIso])[0];
}

function runDigestInTz(tz, { nowIso = NOW_ISO, leads = [] } = {}) {
  const script = `
    import { DatabaseSync } from 'node:sqlite';
    const { runDigest } = await import(${JSON.stringify(DIGEST_URL)});
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE leads (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, email TEXT NOT NULL, team TEXT NOT NULL, created_at TEXT NOT NULL)');
    const ins = db.prepare('INSERT INTO leads (name, email, team, created_at) VALUES (?, ?, ?, ?)');
    for (const l of ${JSON.stringify(leads)}) ins.run(l.name, l.email, l.team, l.createdAt);
    const sent = [];
    const mailer = { async send(m) { sent.push(m); } };
    const r = await runDigest(db, mailer, new Date(${JSON.stringify(nowIso)}));
    console.log(JSON.stringify({
      date: r.date,
      count: r.count,
      leads: r.leads.map((l) => ({ name: l.name, created_at: l.created_at })),
      sent,
    }));
  `;
  const out = execFileSync(
    process.execPath,
    ["--input-type=module", "-e", script],
    {
      env: { ...process.env, TZ: tz },
      encoding: "utf8",
    },
  );
  return JSON.parse(out.trim());
}

// ==========================================================================
// 1. digestWindow — IST correctness (TZ-independent parts)
// ==========================================================================

describe("digestWindow — IST correctness (TZ-independent)", () => {
  it("smoke: returns Date instances for start and end", () => {
    const r = digestWindow(new Date(NOW_ISO));
    assert.ok(r.start instanceof Date);
    assert.ok(r.end instanceof Date);
  });

  it('ymd is always IST "yesterday" regardless of server TZ', () => {
    const tzs = [
      "UTC",
      "Asia/Kolkata",
      "America/New_York",
      "Europe/London",
      "Pacific/Auckland",
    ];
    for (const tz of tzs) {
      const r = digestWindowInTz(tz);
      assert.equal(r.ymd, YESTERDAY, `TZ=${tz} produced ymd=${r.ymd}`);
    }
  });

  it("end is always IST 23:59:59.999 regardless of server TZ", () => {
    const expectedEnd = istIso(YESTERDAY, 23, 59, 59, 999);
    for (const tz of ["UTC", "Asia/Kolkata", "America/New_York"]) {
      const r = digestWindowInTz(tz);
      assert.equal(r.end, expectedEnd, `TZ=${tz} produced end=${r.end}`);
    }
  });

  // ---- the bug: start depends on server TZ ------------------------------

  it("start is IST 00:00:00.000 under TZ=Asia/Kolkata (correct)", () => {
    const r = digestWindowInTz("Asia/Kolkata");
    assert.equal(r.start, istIso(YESTERDAY, 0, 0, 0, 0));
  });

  it("start is IST 00:00:00.000 under TZ=UTC (BUG: currently 05:30 IST)", () => {
    const r = digestWindowInTz("UTC");
    assert.equal(
      r.start,
      istIso(YESTERDAY, 0, 0, 0, 0),
      `under TZ=UTC start=${r.start} — that is 2024-06-09T05:30:00.000 IST, ` +
        `not 00:00 IST; leads in 00:00–05:29 IST will be dropped`,
    );
  });

  it("start is IST 00:00:00.000 under TZ=America/New_York (BUG: wrong by server offset)", () => {
    const r = digestWindowInTz("America/New_York");
    assert.equal(r.start, istIso(YESTERDAY, 0, 0, 0, 0));
  });

  it("window length is 24h − 1ms under correct IST TZ", () => {
    const r = digestWindowInTz("Asia/Kolkata");
    const length = new Date(r.end).getTime() - new Date(r.start).getTime();
    assert.equal(length, 24 * 60 * 60 * 1000 - 1);
  });

  it("window length under TZ=UTC is only 18.5h (BUG)", () => {
    const r = digestWindowInTz("UTC");
    const length = new Date(r.end).getTime() - new Date(r.start).getTime();
    const hours = length / 3_600_000;
    assert.equal(
      length,
      24 * 60 * 60 * 1000 - 1,
      `window is ${hours.toFixed(4)}h, expected 24h — leads in the ` +
        `${(24 - hours).toFixed(2)}h gap are dropped`,
    );
  });
});

// ==========================================================================
// 2. digestWindow — IST day rollover ("now" boundary)
// ==========================================================================

describe('digestWindow — IST day rollover ("now" boundaries)', () => {
  it('resolves yesterday correctly for "now" at every hour boundary IST', () => {
    const cases = [
      { now: "2024-06-10T00:00:00.000+05:30", ymd: "2024-06-09" },
      { now: "2024-06-10T05:29:59.999+05:30", ymd: "2024-06-09" },
      { now: "2024-06-10T05:30:00.000+05:30", ymd: "2024-06-09" },
      { now: "2024-06-10T12:00:00.000+05:30", ymd: "2024-06-09" },
      { now: "2024-06-10T23:59:59.999+05:30", ymd: "2024-06-09" },
    ];
    const results = digestWindowsInTz(
      "Asia/Kolkata",
      cases.map((c) => c.now),
    );
    for (let i = 0; i < cases.length; i++) {
      assert.equal(results[i].ymd, cases[i].ymd, `now=${cases[i].now}`);
    }
  });

  it("now at midnight on Jan 1 → yesterday is Dec 31 of previous year", () => {
    const r = digestWindowInTz("Asia/Kolkata", "2024-01-01T00:00:00.000+05:30");
    assert.equal(r.ymd, "2023-12-31");
    assert.equal(r.start, istIso("2023-12-31", 0, 0, 0, 0));
    assert.equal(r.end, istIso("2023-12-31", 23, 59, 59, 999));
  });

  it("leap year: now at midnight on Mar 1 2024 → yesterday is Feb 29 2024", () => {
    const r = digestWindowInTz("Asia/Kolkata", "2024-03-01T00:00:00.000+05:30");
    assert.equal(r.ymd, "2024-02-29");
  });

  it("non-leap year: now at midnight on Mar 1 2025 → yesterday is Feb 28 2025", () => {
    const r = digestWindowInTz("Asia/Kolkata", "2025-03-01T00:00:00.000+05:30");
    assert.equal(r.ymd, "2025-02-28");
  });

  it("month rollover: now at midnight on Jul 1 → yesterday is Jun 30", () => {
    const r = digestWindowInTz("Asia/Kolkata", "2024-07-01T00:00:00.000+05:30");
    assert.equal(r.ymd, "2024-06-30");
  });

  it("now at 23:59:59.999 IST → yesterday is still the previous day", () => {
    const r = digestWindowInTz("Asia/Kolkata", "2024-06-10T23:59:59.999+05:30");
    assert.equal(r.ymd, "2024-06-09");
  });
});

// ==========================================================================
// 3. runDigest — the 00:00–05:29 IST belt (primary bug)
// ==========================================================================

describe("runDigest — 00:00–05:29 IST belt (the bug)", () => {
  const beltLeads = [
    {
      name: "L-00:00",
      email: "a@x.com",
      team: "T",
      createdAt: istIso(YESTERDAY, 0, 0, 0, 0),
    },
    {
      name: "L-01:00",
      email: "a@x.com",
      team: "T",
      createdAt: istIso(YESTERDAY, 1, 0, 0, 0),
    },
    {
      name: "L-02:00",
      email: "a@x.com",
      team: "T",
      createdAt: istIso(YESTERDAY, 2, 0, 0, 0),
    },
    {
      name: "L-03:00",
      email: "a@x.com",
      team: "T",
      createdAt: istIso(YESTERDAY, 3, 0, 0, 0),
    },
    {
      name: "L-04:00",
      email: "a@x.com",
      team: "T",
      createdAt: istIso(YESTERDAY, 4, 0, 0, 0),
    },
    {
      name: "L-05:00",
      email: "a@x.com",
      team: "T",
      createdAt: istIso(YESTERDAY, 5, 0, 0, 0),
    },
    {
      name: "L-05:29:59.999",
      email: "a@x.com",
      team: "T",
      createdAt: istIso(YESTERDAY, 5, 29, 59, 999),
    },
  ];

  it("under TZ=Asia/Kolkata, all 7 belt leads are included", () => {
    const r = runDigestInTz("Asia/Kolkata", { leads: beltLeads });
    assert.equal(r.count, 7, "all belt leads should be in the digest");
  });

  it("under TZ=UTC, all 7 belt leads are MISSED (BUG)", () => {
    const r = runDigestInTz("UTC", { leads: beltLeads });
    assert.equal(
      r.count,
      7,
      `expected 7, got ${r.count} — 00:00–05:29 IST leads are dropped because ` +
        `start=05:30 IST under TZ=UTC`,
    );
  });
});

// ==========================================================================
// 4. runDigest — full day coverage
// ==========================================================================

describe("runDigest — full day coverage", () => {
  const hourlyLeads = Array.from({ length: 24 }, (_, h) => ({
    name: `L-${String(h).padStart(2, "0")}:00`,
    email: "a@x.com",
    team: "T",
    createdAt: istIso(YESTERDAY, h, 0, 0, 0),
  }));

  it("TZ=Asia/Kolkata: all 24 hourly leads are included", () => {
    const r = runDigestInTz("Asia/Kolkata", { leads: hourlyLeads });
    assert.equal(r.count, 24);
  });

  it("TZ=UTC: only 18 of 24 hourly leads are included (BUG)", () => {
    const r = runDigestInTz("UTC", { leads: hourlyLeads });
    assert.equal(
      r.count,
      24,
      `expected 24, got ${r.count} — the 6 hourly leads before 05:30 IST are dropped`,
    );
  });
});

// ==========================================================================
// 5. runDigest — exact window boundaries
// ==========================================================================

describe("runDigest — exact window boundaries", () => {
  // Window for "yesterday" (2024-06-09 IST) should be:
  //   [2024-06-08T18:30:00.000Z, 2024-06-09T18:29:59.999Z]
  const boundaryLeads = [
    // Day before yesterday, last ms — should be EXCLUDED in every TZ.
    {
      name: "prev-day-23:59:59.998",
      email: "a@x.com",
      team: "T",
      createdAt: istIso("2024-06-08", 23, 59, 59, 998),
    },
    // First instant of yesterday IST — should be INCLUDED.
    {
      name: "start-00:00:00.000",
      email: "a@x.com",
      team: "T",
      createdAt: istIso(YESTERDAY, 0, 0, 0, 0),
    },
    // Last instant of yesterday IST — should be INCLUDED.
    {
      name: "end-23:59:59.999",
      email: "a@x.com",
      team: "T",
      createdAt: istIso(YESTERDAY, 23, 59, 59, 999),
    },
    // First instant of today IST — should be EXCLUDED.
    {
      name: "today-00:00:00.000",
      email: "a@x.com",
      team: "T",
      createdAt: istIso("2024-06-10", 0, 0, 0, 0),
    },
    {
      name: "today-00:00:00.001",
      email: "a@x.com",
      team: "T",
      createdAt: istIso("2024-06-10", 0, 0, 0, 1),
    },
  ];

  it("TZ=Asia/Kolkata: includes exactly [start-00:00:00.000, end-23:59:59.999]", () => {
    const r = runDigestInTz("Asia/Kolkata", { leads: boundaryLeads });
    assert.deepEqual(
      r.leads.map((l) => l.name),
      ["start-00:00:00.000", "end-23:59:59.999"],
    );
  });

  it("TZ=UTC: start-00:00:00.000 is dropped (BUG)", () => {
    const r = runDigestInTz("UTC", { leads: boundaryLeads });
    assert.deepEqual(
      r.leads.map((l) => l.name),
      ["start-00:00:00.000", "end-23:59:59.999"],
      "the first instant of yesterday IST must be included",
    );
  });

  it("prev-day last ms and today first ms are excluded in every TZ", () => {
    for (const tz of ["UTC", "Asia/Kolkata", "America/New_York"]) {
      const r = runDigestInTz(tz, { leads: boundaryLeads });
      const names = r.leads.map((l) => l.name);
      assert.ok(
        !names.includes("prev-day-23:59:59.998"),
        `${tz}: prev-day leaked in`,
      );
      assert.ok(
        !names.includes("today-00:00:00.000"),
        `${tz}: today 00:00 leaked in`,
      );
      assert.ok(
        !names.includes("today-00:00:00.001"),
        `${tz}: today 00:00.001 leaked in`,
      );
    }
  });
});

// ==========================================================================
// 6. runDigest — output shape (mailer + body)
// ==========================================================================

describe("runDigest — output shape", () => {
  it('no leads: count=0, body says "No new leads on YYYY-MM-DD."', () => {
    const r = runDigestInTz("Asia/Kolkata", { leads: [] });
    assert.equal(r.date, YESTERDAY);
    assert.equal(r.count, 0);
    assert.equal(r.sent.length, 1);
    assert.equal(r.sent[0].to, SALES_HEAD);
    assert.equal(r.sent[0].subject, `Lead summary for ${YESTERDAY}`);
    assert.equal(r.sent[0].body, `No new leads on ${YESTERDAY}.`);
  });

  it("with leads: body lists each lead in created_at order", () => {
    const leads = [
      {
        name: "Asha",
        email: "asha@example.com",
        team: "North",
        createdAt: istIso(YESTERDAY, 15, 0, 0, 0),
      },
      {
        name: "Bala",
        email: "bala@example.com",
        team: "South",
        createdAt: istIso(YESTERDAY, 9, 0, 0, 0),
      },
    ];
    const r = runDigestInTz("Asia/Kolkata", { leads });
    assert.equal(r.count, 2);
    assert.equal(r.sent.length, 1);
    assert.equal(r.sent[0].subject, `Lead summary for ${YESTERDAY}`);
    assert.equal(
      r.sent[0].body,
      `2 new leads on ${YESTERDAY}:\n- Bala (bala@example.com), South\n- Asha (asha@example.com), North`,
    );
  });
});
```

## What each group catches

| Group                       | What it verifies                                                       | Fails now?                             |
| --------------------------- | ---------------------------------------------------------------------- | -------------------------------------- |
| **1. TZ-independent parts** | `ymd` and `end` are correct in any TZ; `start` is wrong under UTC/NY   | `start` + `length` tests **fail**      |
| **2. Day rollover**         | `now` at 00:00 / 05:29 / 05:30 / 23:59 IST, month/year/leap boundaries | passes (ymd is already TZ-independent) |
| **3. Belt 00:00–05:29 IST** | the exact region the bug drops                                         | **fails** under UTC                    |
| **4. Full day**             | 24 hourly leads all included                                           | **fails** under UTC (18/24)            |
| **5. Exact boundaries**     | `>= start` and `<= end` inclusivity, neighbours excluded               | **fails** under UTC (start dropped)    |
| **6. Output shape**         | subject/body format, ordering, empty case                              | passes                                 |

## Running

```bash
# Run the suite (default TZ doesn't matter — subprocesses pin their own)
node --test test/digest.test.mjs

# Prove it locally against the current code under TZ=UTC
TZ=UTC node --test test/digest.test.mjs
```

## Notes / caveats

- **`node:sqlite` warnings** print on stderr; `execFileSync` reads stdout, so JSON parsing is unaffected.
- **Assumption documented by the tests**: `created_at` is stored in UTC ISO-8601 format (e.g. from `new Date().toISOString()`), which is what `start.toISOString()` / `end.toISOString()` compare against lexically. If leads are ever stored with `+05:30` offsets, the `>=` / `<=` string comparisons will silently break — worth a lint/assert elsewhere.
- **One dependency to confirm**: the tests import `runDigest` from `../src/digest.js` and `digestWindow` from the same module. Adjust the path if your source layout differs.
- Once the fix lands (e.g. `new Date(\`${ymd}T00:00:00.000+05:30\`)`), the "BUG" tests should be renamed/annotated — their assertions are already the correct expectations, so they will simply pass.

---

can you simplied the test file above in js with error simplifyied and stated in a single sentence for easy understanding, do proper error handling remove unnecesssary test cases and only keep test cases which shows why the issue in IST start and end, casue the issue and later when the start format is fixed it should pass all the test cases.

---

# `test/digest.test.js`

```js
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
```

## What each test proves

| Test                      | Purpose                                               | Fails today? |
| ------------------------- | ----------------------------------------------------- | ------------ |
| `TZ=UTC` sanity           | Guards against false-green on an IST laptop           | no           |
| `start is 00:00 IST`      | **Root cause** — missing `+05:30` in the start string | **yes**      |
| `end is 23:59:59.999 IST` | Control — end already has `+05:30`, must stay correct | no           |
| `24h window`              | Symptom — buggy window is only 18.5h                  | **yes**      |
| `00:00–05:29 belt`        | **Real impact** — the data-loss region                | **yes**      |
| `24 hourly leads`         | Broader impact — 6/24 hours dropped under UTC         | **yes**      |
| `boundaries inclusive`    | Start edge gets dropped with the bug                  | **yes**      |

**After the fix** (`new Date(\`${ymd}T00:00:00.000+05:30\`)` or `new Date(\`${ymd}T00:00:00\` + '+05:30')`), every test passes with **zero test changes**.

## Run

```bash
node --test test/digest.test.js
```

---
