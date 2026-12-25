## Extra Finding

How I found it: The very first time I ran npm test it crashed with
"Cannot find module .../test". This is on Node v22.21.0 (the version
my shell reported). So nothing could run until this was fixed.

Cause: package.json had "node --test test/", and this Node version
does not take a directory there.

Fix: Changed the test script in package.json to
"node --test test/\*.test.js". All 4 original tests pass after this.

## 1. Email digest not working

How I found it: Lead that come late night are missing from the next morning's summary. So it's related to some scheduling that has been done but not functioning
as expected. Its working but not as it should be. Checking the scheduling that has been made. and how it store data and how it identifies which leads to
send in the next day summary. The last api in the app.js schedules at every morning 9:00 AM IST. The runDigest in `server/lib/digest.js` was built with
`new Date(\`${ymd}T00:00:00\`)` for the start and `new Date(\`${ymd}T23:59:59.999+05:30\`)`for the end. The end has the IST offset but the start does not, 
 so the start uses the server's local time zone. The comment above it says "The server runs in the Mumbai region, so local midnight is IST midnight", 
 and the README says the same. That is not true, Lambda's`TZ`defaults to UTC in every region. So the window was 05:30 IST to 23:59 IST, and
leads from 00:00 to 05:29 IST were never in any summary.

Cause: `server/lib/digest.js` built the start of the window without an
offset, so it used the server's local zone (UTC on Lambda = 05:30 IST). The
end had `+05:30`. The window therefore missed 00:00–05:29 IST every day.

Fix: Added `+05:30` to the start date. Fixed the wrong comment in
`digest.js` and the wrong line in `README.md` (line 74). Did not rely on
setting `TZ` in deployment.

## 2. The Leads today counter sometimes drops back to zero on the live site. It works fine on the developer's laptop

How I found it: I opened `server/app.js` and saw `leadsToday` is a plain variable inside `createApp` (`let leadsToday = 0`), next to `counterDay = clock().toDateString()`. On a laptop that is one long-running process, so the count survives. On Lambda each copy has its own variable and idle copies are frozen and shut down, so a new copy starts at 0. `toDateString()`is also server-local time, so on Lambda the day changes at 05:30 IST instead of 00:00 IST. And `/api/stats` never re-checks for a new day, so it can show yesterday's count until a new lead arrives.

Cause: `leadsToday` and `counterDay` are in-memory state inside
`createApp`. Lambda runs several copies and shuts idle ones down, so each
copy has its own count and new copies start at 0. `toDateString()` uses
server-local time, so the day changes at 05:30 IST on Lambda.

Fix: Deleted `leadsToday` and `counterDay`. `GET /api/stats` now counts
leads in the database for the current IST day using `clock()`:
`created_at >= <IST midnight today> AND created_at <= <IST 23:59:59.999
today>`.

## 3. The leads list takes several seconds to load now that we have a few hundred leads.

How I found it: The report said the leads list loads slowly and when I opened `GET /api/leads` in `app.js` ans saw it does a query for getting the leads, then for every lead it does two more queries, one for the owner's
name and one for the notes count. So with 400 leads this is up to ~800 extra queries. The database is SQLite service and every query checks the whole leads and for ~800 queries it will take a lot of time.

Cause: N+1 queries in `GET /api/leads` — one query for the list, then
one for the owner and one for the note count per lead.

Fix: Replaced the per-lead queries with one statement that does a
`LEFT JOIN users` for `owner_name` and a subquery for `notes_count`.
Kept the same scope and `ORDER BY`. Did not add pagination.

## 4 : Sales Manager can see leads that belong to the accounts team

How I found it: I checked the DB script and it has 'team' field in the 'leads' table and by default it assign it to sales. And then I check the DB and DB has multiple leads and leads are properly assigned to sales and accounts team. In a role-based access system every user should only see what their role allows. But in
`server/lib/access.js` both `admin` and `manager` return `1 = 1`, which puts them on the same level — that is not correct. A manager should only see
leads in their own team. Then I checked where `leadScope` is used and I saw it is used in `GET /api/leads` but not in `GET /api/leads/:id`, so a
manager can still open an accounts lead by id. I also observed other minor issue but choose to ignore them and mention them below as fixing those is not asked and reporting them is my task.

Cause: `server/lib/access.js` gave `manager` the same `1 = 1` scope as
`admin`, so the list showed every team's leads. `GET /api/leads/:id` did
not call `leadScope` at all, so any signed-in user could read any lead
by id.

Fix: In `access.js`, `admin` stays `1 = 1`, `manager` becomes
`leads.team = ?`, `member` is unchanged. `GET /api/leads/:id` now uses
`leadScope` and returns 404 (not 403) for out-of-scope leads so ids are
not confirmed to exist.

## 5. Notes on every lead show up empty

How I found it: The report said the notes show up empty after the
latest DB migration, so I started from the newest migration and
traced back. That also tells me the notes were showing before and
broke with that migration. I opened 003_notes_content.sql and saw
the UPDATE used `WHERE content IS NOT NULL` on a column that had
just been added. At that point every row was NULL, so nothing got
copied. And seed.js inserts only `body`, so freshly seeded notes
stay empty too even after a correct backfill. So there are two
things to handle: backfill the existing rows, and make sure new
rows get a content.

Cause: server/migrations/003_notes_content.sql ran
`UPDATE notes SET content = body WHERE content IS NOT NULL`
on a column that was NULL for every row, so nothing was copied.
server/seed.js inserted only `body`, so freshly seeded notes were
empty too even after a correct backfill.

Fix: Added 004_backfill_note_content.sql with
`UPDATE notes SET content = body WHERE content IS NULL;` (003 left
untouched — it already ran in production). seed.js now writes both
body and content. `body` kept.

## 6. Some people get our thank-you message twice, and their lead shows up twice in the list.

How I found it: I checked at `POST /api/leads` in `server/app.js` and saw
`submission_id` is read from the body and written to the row, but nothing
checks whether it was already used. I grepped `submission_id` and saw the
column exists in `001_init.sql` but has no unique index. The README says
mobile users on slow connections often tap Send more than once, so two
requests arrive with the same `submission_id`. I also saw the email is
sent _before_ the insert, so both requests send mail and both insert. two concurrent requests can both pass the check during await mailer.send, or run on two different Lambda copies.

Cause: no unique constraint on `leads.submission_id`, and the email was
sent before the insert. So a double tap created two leads and two emails.

Fix: Added `005_unique_submission_id.sql`: first set `submission_id = NULL`
on all but the lowest-id row of each duplicated non-null value (keeps the
rows — never delete), then `CREATE UNIQUE INDEX` on
`leads(submission_id)` (multiple NULLs allowed). `POST /api/leads` now
inserts first with `ON CONFLICT(submission_id) DO NOTHING`; if
`changes === 0` it returns 200 with the existing lead's id and sends no
email; otherwise it sends the email and returns 201. The email is wrapped
in try/catch so a failed send still returns 201 (the lead is saved).
Missing, empty or non-string `submission_id` is treated as NULL.
