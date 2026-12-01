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
- Log dates use the device's local date (`localISODate()`), not UTC.

## Checks
    node tests/check-templates.mjs        # no dependencies; verifies HTML templates have balanced tags
    python3 tests/day-editor.e2e.py       # needs: pip install playwright && playwright install chromium
    python3 tests/training-tools.e2e.py   # tools.js features + local-date fix
    python3 tests/more-tools.e2e.py       # warm-ups, notes, RPE, weekly review, move session, backup nudge …
                                          # set CHROME=/path/to/chrome to use an existing browser

Run both before deploying. The first would have caught the stray `</div>` that broke "Add exercise".

## Release note
When `public/` changes, bump `CACHE_NAME` in `public/service-worker.js`.
