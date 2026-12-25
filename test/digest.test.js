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
import { digestWindow } from "../server/lib/digest.js";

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
