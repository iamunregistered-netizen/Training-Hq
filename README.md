# Training HQ

Offline-first training planner, deployed on Cloudflare Workers (`wrangler.jsonc`).

## Layout
- `public/` — the served app. **This is the only copy of the front-end; edit here.**
  - `index.html` — markup only
  - `styles.css` — all styles (previously three inline `<style>` blocks)
  - `app.js` — app logic, `sync.js` — backup/sync, `service-worker.js` — offline cache
- `src/index.js` — Worker API for sync (D1: see `schema.sql`, `SETUP-SYNC.txt`)
- `tests/` — checks (below)
- `archive/` — retired patch scripts and stale copies; not deployed

## Plan page features
- Weekly plan scrolls sideways (day chips jump; today is highlighted); week ‹ › arrows; per-day **Copy…** and **Duplicate week**.
- `±` on an exercise row opens a quick editor for sets / reps / load; drag handles and ↑/↓ reorder.
- Day editor: ‹ / › (or swipe the bar) saves and switches day. Removing an exercise, saving a day, reordering, copying and duplicating a week all offer **Undo** in the toast.
- Edits to weeks 2+ go through `mutableDayPlan()`, which materialises the week so changes persist.

## Workout & progress tools (`public/tools.js`)
Loaded after `app.js`; it wraps `openWorkout`, `saveWorkout`, `closeModal`, `renderProgram`, `renderProgress` and `renderSettings` rather than editing them.
- **Logging:** last-time values with "Use these", floating rest timer (default rest, ±15 s, sound), screen wake lock, plate calculator, swap an exercise for today / in the plan.
- **Progress:** records (heaviest, est. 1RM, rep bests) with "New PR" on save, calendar heatmap + week streaks, volume by muscle group, bodyweight log.
- **Plan:** Deload copy of a week. Tool settings (bar, plates, default rest, wake lock, sound) are in Settings.
- **Also in `tools.js`:** warm-up ramp (reference only, not logged), add an exercise to a session, persistent exercise notes, RPE-based load suggestion, session timer (length stored on logs as `sessionSec`), offer to raise a max after a strong set, weekly review, per-exercise charts, backup nudge / install prompt, and **Move…** a session to another day (swaps if occupied; this week only).
- Cross-device sync (`sync.js`) carries tool settings, bodyweight log, swaps, muscle tags and notes. They sync as part of the settings record, so the most recent edit wins.
- **Logs are editable:** reopening a day restores the saved weight, reps, RPE and ticks (and treadmill fields) from the most recent saved date for that program / week / day, and loads that date. Saving replaces that session's earlier logs (same date) instead of adding copies; if a save fails the old logs are kept. Photos and session length are carried over.
- **Pre-fill:** the log's boxes start from your most recent entry for each exercise (set by set), whatever week or weekday it was logged. Pre-filled numbers are never saved unless you tick a set or edit them. Treadmill fields are not pre-filled (they would be saved); a one-tap "Use these" fills them. Turn it off in Settings → Training tools (off = the older behaviour: last week's numbers on the same day, otherwise the plan).
- **Date box:** choosing a date in the log shows what was saved on that date (and switches the week box to match), or pre-fills from the most recent earlier entry. If you have unsaved numbers it asks before replacing them.
- **Startup day:** the app opens on today's weekday, and moves on at midnight if left open. Planning rows show supersets with the same colours and "SUPERSET n" labels as the workout dialog.
- Log dates use the device's local date (`localISODate()`), not UTC.

## Checks
    node tests/check-templates.mjs        # no dependencies; verifies HTML templates have balanced tags
    python3 tests/day-editor.e2e.py       # needs: pip install playwright && playwright install chromium
    python3 tests/training-tools.e2e.py   # tools.js features + local-date fix
    python3 tests/more-tools.e2e.py       # warm-ups, notes, RPE, weekly review, move session, backup nudge …
    python3 tests/review-fixes.e2e.py     # restore/replace logs, startup day, plan supersets
    python3 tests/prefill-and-dates.e2e.py # pre-fill from the most recent entry, date box
                                          # set CHROME=/path/to/chrome to use an existing browser

Run both before deploying. The first would have caught the stray `</div>` that broke "Add exercise".

## Release note
When `public/` changes, bump `CACHE_NAME` in `public/service-worker.js`.
