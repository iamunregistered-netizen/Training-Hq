#!/usr/bin/env python3
"""End-to-end checks for:
  1. logged numbers are kept in the boxes when a workout is reopened, and re-saving replaces (never duplicates) a session
  2. the app opens on today's weekday (not the last logged day) and rolls over at midnight
  3. supersets are highlighted on the planning overview

    python3 tests/review-fixes.e2e.py            # or CHROME=/path/to/chrome python3 ...
"""
import asyncio, http.server, os, socketserver, sys, threading
from datetime import datetime, timedelta, timezone
from pathlib import Path
from playwright.async_api import async_playwright

PUBLIC = Path(__file__).resolve().parent.parent / 'public'
FAILS = []


def ok(label, cond, extra=''):
    print(('PASS  ' if cond else 'FAIL  ') + label + (f'   [{extra}]' if extra and not cond else ''))
    if not cond:
        FAILS.append(label)


class Quiet(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **k):
        super().__init__(*a, directory=str(PUBLIC), **k)

    def log_message(self, *a):
        pass


socketserver.TCPServer.allow_reuse_address = True
srv = socketserver.TCPServer(('127.0.0.1', 0), Quiet)
URL = f'http://127.0.0.1:{srv.server_address[1]}/index.html'
threading.Thread(target=srv.serve_forever, daemon=True).start()


def launch_args():
    a = dict(args=['--no-sandbox'])
    if os.environ.get('CHROME'):
        a['executable_path'] = os.environ['CHROME']
    elif Path('/opt/pw-browsers/chromium-1243/chrome-linux64/chrome').exists():
        a['executable_path'] = '/opt/pw-browsers/chromium-1243/chrome-linux64/chrome'
    return a


def card(pg, name):
    return pg.locator(f'#workoutExercises .exercise[data-name="{name}"]')


async def open_workout(pg, day='Thursday', keep_checks=True):
    if not keep_checks:
        await pg.evaluate("state.checklists = {}; save()")
    await pg.evaluate(f"openWorkout('{day}')")
    await pg.wait_for_selector('#workoutExercises .exercise')
    await pg.wait_for_timeout(200)


async def fill_set(c, i, w=None, r=None, rpe=None, tick=True):
    row = c.locator('.setrow').nth(i)
    if w is not None:
        await row.locator('[data-field=weight]').fill(str(w))
    if r is not None:
        await row.locator('[data-field=reps]').fill(str(r))
    if rpe is not None:
        await row.locator('[data-field=rpe]').fill(str(rpe))
    if tick:
        await row.locator('[data-setcheck]').click()


ROWS = """c => [...c.querySelectorAll('.setrow')].map(r => ({
  w: r.querySelector('[data-field=weight]').value, r: (r.querySelector('[data-field=reps]')||{}).value, rpe: r.querySelector('[data-field=rpe]').value,
  on: r.querySelector('[data-setcheck]').classList.contains('checked')}))"""
LOGS = "(name) => state.logs.filter(l => l.exercise === name).map(l => ({w: l.weight, r: l.reps, rpe: l.rpe, id: l.id}))"


async def save(pg):
    await pg.click('#modalButtons >> text=Save session')
    await pg.wait_for_timeout(600)


async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch(**launch_args())
        ctx = await b.new_context(viewport={'width': 430, 'height': 900})
        pg = await ctx.new_page()
        errors = []
        pg.on('pageerror', lambda e: errors.append(str(e)))
        pg.on('console', lambda m: errors.append('console.error: ' + m.text) if m.type == 'error' and 'Failed to load resource' not in m.text else None)
        await pg.goto(URL)
        await pg.wait_for_timeout(1200)
        today = await pg.evaluate("localISODate()")
        ago = lambda n: (datetime.strptime(today, '%Y-%m-%d') - timedelta(days=n)).strftime('%Y-%m-%d')

        # ── 1a. numbers are restored into the boxes ──────────────────────────────────────────────────────────────────
        await pg.evaluate("state.logs = []; state.checklists = {}; state.settings = {keepAwake:false}; save()")
        await open_workout(pg)
        cp, fs = card(pg, 'Chest press'), card(pg, 'Front squat')
        plan_row2 = (await cp.evaluate(ROWS))[2]
        await fill_set(cp, 0, 77.5, 6, 8)
        await fill_set(cp, 1, 75, 7, 9)
        await fill_set(fs, 0, 100, 5, 7.5)
        await save(pg)
        ok('the workout saved (Chest press 2 sets, Front squat 1)', len(await pg.evaluate(LOGS, 'Chest press')) == 2 and len(await pg.evaluate(LOGS, 'Front squat')) == 1)
        await open_workout(pg)
        cp, fs = card(pg, 'Chest press'), card(pg, 'Front squat')
        rows = await cp.evaluate(ROWS)
        ok('reopening shows the saved weight, reps and RPE in the boxes', rows[0] == {'w': '77.5', 'r': '6', 'rpe': '8', 'on': True} and rows[1] == {'w': '75', 'r': '7', 'rpe': '9', 'on': True}, rows)
        ok('…with the sets you completed still ticked', rows[0]['on'] and rows[1]['on'])
        ok('…and the set you did not log left as planned and unticked', rows[2]['on'] is False and rows[2] == plan_row2, rows[2])
        ok('other exercises keep their own saved numbers', (await fs.evaluate(ROWS))[0] == {'w': '100', 'r': '5', 'rpe': '7.5', 'on': True})
        ok('exercises that were never logged are untouched', not any(r['on'] for r in await card(pg, 'Lat pulldown').evaluate(ROWS)))
        ok('the cards open expanded so the numbers are visible', await cp.evaluate("c=>c.classList.contains('is-expanded')"))
        ok('the date box shows the saved date, with a note saying so', await pg.input_value('#logDate') == today and 'Showing the numbers you saved' in await pg.text_content('.restorenote'))
        ok('restoring ticks does not start the rest timer or the session clock', not await pg.is_visible('#restPill') and 'starts at your first set' in await pg.text_content('#sessMeta'))

        # ── 1b. re-saving replaces, never duplicates ────────────────────────────────────────────────────────────────────
        await save(pg)
        ok('saving again unchanged keeps one copy of each set (no doubling)', len(await pg.evaluate(LOGS, 'Chest press')) == 2 and len(await pg.evaluate(LOGS, 'Front squat')) == 1, await pg.evaluate("state.logs.length"))
        await open_workout(pg)
        await card(pg, 'Chest press').locator('.setrow').nth(0).locator('[data-field=weight]').fill('80')
        await save(pg)
        ws = [l['w'] for l in await pg.evaluate(LOGS, 'Chest press')]
        ok('editing a number replaces the old one (80 and 75, no 77.5)', sorted(ws) == [75, 80], ws)
        await open_workout(pg)
        ok('…and the edited number is what you see next time', (await card(pg, 'Chest press').evaluate(ROWS))[0]['w'] == '80')
        await save(pg)

        # extra sets beyond the plan, and a gap in the middle
        await pg.evaluate("state.logs = []; state.checklists = {}; save()")
        await open_workout(pg)
        cp = card(pg, 'Chest press')
        await fill_set(cp, 0, 60, 8)
        await fill_set(cp, 2, 62.5, 6)          # row 2 ticked, row 1 skipped
        await cp.locator('[data-addset]').click(); await cp.locator('[data-addset]').click()
        await fill_set(cp, 4, 65, 5)            # a 5th set the plan did not have
        await save(pg)
        await open_workout(pg)
        rows = await card(pg, 'Chest press').evaluate(ROWS)
        ok('sets added beyond the plan come back (5 rows)', len(rows) == 5, len(rows))
        ok('a skipped set in the middle stays unticked, the others return in their own rows', [r['on'] for r in rows] == [True, False, True, False, True] and rows[2]['w'] == '62.5' and rows[4]['w'] == '65', rows)

        # ── 1c. old duplicates (from earlier double-saves) collapse to the latest numbers ────────────────────────────────
        await pg.evaluate(r"""(today) => { const p = active().name; const mk = (id, w, r) => ({id, timestamp: Date.now(), date: today, day: 'Thursday', week: 1, program: p, exercise: 'Chest press', weight: w, sets: 1, reps: r, rpe: 0, type: 'exercise', done: true});
          state.logs = [mk('aaaaaaaa-1111-2222-3333-444444444444-0', 60, 8), mk('aaaaaaaa-1111-2222-3333-444444444444-1', 60, 8),
                        mk('bbbbbbbb-1111-2222-3333-444444444444-0', 62.5, 6), mk('bbbbbbbb-1111-2222-3333-444444444444-1', 62.5, 6), mk('bbbbbbbb-1111-2222-3333-444444444444-2', 62.5, 6)];
          state.checklists = {}; save(); }""", today)
        await open_workout(pg)
        rows = await card(pg, 'Chest press').evaluate(ROWS)
        ok('legacy duplicate saves show the newest numbers once (3 rows, not 5)', len(rows) == 3 and all(r['w'] == '62.5' and r['r'] == '6' for r in rows), rows)
        await save(pg)
        ok('saving cleans the duplicates up (3 logged sets remain)', len(await pg.evaluate(LOGS, 'Chest press')) == 3)

        # ── 1d. a failed save keeps your saved session ────────────────────────────────────────────────────────────────────
        await open_workout(pg)
        await pg.evaluate("document.querySelectorAll('#workoutExercises .setrow [data-field=weight]').forEach(i=>i.value='');document.querySelectorAll('#workoutExercises [data-setcheck].checked').forEach(b=>b.classList.remove('checked'))")
        await pg.click('#modalButtons >> text=Save session')
        await pg.wait_for_timeout(400)
        ok('with nothing left to save, the app says so and keeps the dialog open', 'Enter a weight' in await pg.text_content('#toast') and await pg.is_visible('#workoutExercises'))
        ok('…and your earlier saved sets are still there', len(await pg.evaluate(LOGS, 'Chest press')) == 3)
        await pg.click('#closeModal')
        await open_workout(pg)
        ok('…and still come back in the boxes', (await card(pg, 'Chest press').evaluate(ROWS))[0]['w'] == '62.5')
        await pg.click('#closeModal')

        # ── 1e. photo and session length survive a re-save ──────────────────────────────────────────────────────────────────
        await pg.evaluate(r"""(today) => { const p = active().name; state.logs = [0, 1].map(i => ({id: 'cccccccc-1111-2222-3333-444444444444-' + i, timestamp: Date.now(), date: today, day: 'Thursday', week: 1, program: p, exercise: 'Chest press', weight: 60, sets: 1, reps: 8, rpe: 0, type: 'exercise', done: true, photoNote: 'data:image/png;base64,AAAA', sessionSec: 3000})); state.checklists = {}; save(); }""", today)
        await open_workout(pg)
        await save(pg)
        keep = await pg.evaluate("state.logs.filter(l=>l.exercise==='Chest press').map(l=>[l.photoNote,l.sessionSec])")
        ok('a saved photo and the session length are kept when you re-save', len(keep) == 2 and all(k == ['data:image/png;base64,AAAA', 3000] for k in keep), keep)

        # ── 1f. a session saved under another date comes back with that date ───────────────────────────────────────────────
        await pg.evaluate("state.logs = []; state.checklists = {}; save()")
        await open_workout(pg)
        await pg.fill('#logDate', ago(3))
        await fill_set(card(pg, 'Chest press'), 0, 70, 5, 8)
        await save(pg)
        await open_workout(pg)
        ok('reopening later loads the session from its own date', await pg.input_value('#logDate') == ago(3) and (await card(pg, 'Chest press').evaluate(ROWS))[0]['w'] == '70')
        await pg.click('#closeModal')

        # ── 1g. treadmill / run fields ────────────────────────────────────────────────────────────────────────────────────────
        run = await pg.evaluate(r"""(() => { for (const d of PLAN_DAYS) { const it = (dayPlanForWeek(d, 1).items || []).find(i => /treadmill|aerobic run/i.test(i.name)); if (it) return {day: d, name: it.name}; } return null; })()""")
        ok('(setup) the default program has a run exercise', run is not None, run)
        if run:
            await pg.evaluate("state.logs = []; state.checklists = {}; save()")
            await open_workout(pg, run['day'])
            rc = card(pg, run['name'])
            await rc.locator('[data-runfield=duration]').fill('25'); await rc.locator('[data-runfield=distance]').fill('4.2'); await rc.locator('[data-runfield=speed]').fill('10.1')
            await save(pg)
            await open_workout(pg, run['day'])
            rc = card(pg, run['name'])
            vals = [await rc.locator(f'[data-runfield={k}]').input_value() for k in ('duration', 'distance', 'speed')]
            ok('treadmill duration, distance and speed come back', vals == ['25', '4.2', '10.1'], vals)
            await save(pg)
            ok('…and re-saving a run does not duplicate it', await pg.evaluate("(n)=>state.logs.filter(l=>l.exercise===n).length", run['name']) == 1)

        # ── 3. supersets on the planning overview ─────────────────────────────────────────────────────────────────────────────
        await pg.evaluate(r"""(() => { const it = active().days.Thursday.items; it[0].supersetGroup = 'ss-a'; it[1].supersetGroup = 'ss-a'; it[3].supersetGroup = 'ss-b'; it[4].supersetGroup = 'ss-b';
          const m = active().days.Monday.items; m[0].supersetGroup = 'ss-m'; m[1].supersetGroup = 'ss-m'; save(); navigate('program'); })()""")
        await pg.wait_for_timeout(400)
        thu = pg.locator('.program-day-card[data-day-card="Thursday"]')
        ok('superset exercises are marked on their Plan rows (4 of them on Thursday)', await thu.locator('.program-exercise-row.superset-row').count() == 4)
        badges = await thu.locator('.ss-badge').all_text_contents()
        ok('…labelled SUPERSET 1 / SUPERSET 2 like the workout dialog', badges == ['SUPERSET 1', 'SUPERSET 1', 'SUPERSET 2', 'SUPERSET 2'], badges)
        ok('exercises that are not in a superset are left plain', await thu.locator('.program-exercise-row:not(.superset-row)').count() == 4 and await thu.locator('.program-exercise-row:not(.superset-row) .ss-badge').count() == 0)
        css = await pg.evaluate(r"""(() => { const rows = [...document.querySelectorAll('.program-day-card[data-day-card="Thursday"] .program-exercise-row')];
          const v = r => getComputedStyle(r).getPropertyValue('--ss-border').trim(); const bg = r => getComputedStyle(r.querySelector('.program-exercise-link')).backgroundColor;
          return {a: v(rows[0]), a2: v(rows[1]), b: v(rows[3]), plain: bg(rows[2]), sup: bg(rows[0]), supB: bg(rows[3])}; })()""")
        ok('each superset gets its own colour (both members share it)', css['a'] and css['a'] == css['a2'] and css['a'] != css['b'], css)
        ok('…and the highlighted rows are visibly different from plain ones', css['sup'] != css['plain'] and css['supB'] != css['plain'], css)
        sub = await thu.locator('.program-day-heading span').text_content()
        ok('the day header counts its supersets ("2 supersets")', '2 supersets' in sub, sub)
        ok('a single superset is counted in the singular', '1 superset' in await pg.locator('.program-day-card[data-day-card="Monday"] .program-day-heading span').text_content() and '1 supersets' not in await pg.locator('.program-day-card[data-day-card="Monday"] .program-day-heading span').text_content())
        await pg.evaluate("state.logs = []; state.checklists = {}; save()")
        await open_workout(pg, 'Thursday')
        wk = await pg.evaluate(r"""(() => { const c = [...document.querySelectorAll('#workoutExercises .exercise.superset-exercise')]; const tag = e => e.querySelector('.superset-tag').textContent.trim();
          return {n: c.length, tags: c.map(tag), border: getComputedStyle(c[0]).getPropertyValue('--ss-border').trim(), border2: getComputedStyle(c[2]).getPropertyValue('--ss-border').trim()}; })()""")
        ok('the workout dialog uses the same labels and colours as the plan', wk['n'] == 4 and wk['tags'] == ['SUPERSET 1', 'SUPERSET 1', 'SUPERSET 2', 'SUPERSET 2'] and wk['border'] == css['a'] and wk['border2'] == css['b'], (wk, css))
        await pg.click('#closeModal')
        await pg.evaluate("navigate('program')")
        await pg.wait_for_timeout(300)
        await pg.locator('.program-day-card[data-day-card="Thursday"] .program-exercise-row').nth(0).locator('[data-move-exercise][data-dir="1"]').click()
        await pg.wait_for_timeout(300)
        ok('superset highlighting survives re-rendering after an edit', await pg.locator('.program-day-card[data-day-card="Thursday"] .program-exercise-row.superset-row').count() == 4)

        ok('no page errors or console errors', not errors, errors)
        await ctx.close()

        # ── 2. startup day ────────────────────────────────────────────────────────────────────────────────────────────────────────
        ctx2 = await b.new_context(viewport={'width': 430, 'height': 900})
        pg2 = await ctx2.new_page()
        wed = datetime(2026, 12, 2, 12, 0, 0, tzinfo=timezone.utc)
        await pg2.clock.set_fixed_time(wed)
        await pg2.goto(URL)
        await pg2.wait_for_timeout(1000)
        ok('(clock) today is Wednesday', await pg2.evaluate("dayName(new Date())") == 'Wednesday')
        await pg2.evaluate("state.lastLoggedDay = {day: 'Friday', program: active().name, week: 1, date: '2026-11-27'}; save()")
        await pg2.clock.set_fixed_time(wed)
        await pg2.goto(URL)
        await pg2.wait_for_timeout(1000)
        sel = await pg2.evaluate("({day: selectedDay, hero: document.getElementById('heroTitle').textContent, btn: document.querySelector('.daybtn.selected')?.textContent})")
        ok('the app opens on today (Wednesday) even though Friday was logged last', sel['day'] == 'Wednesday' and sel['hero'] == 'Ready for today?' and (sel['btn'] or '').startswith('Wed'), sel)
        await pg2.evaluate("openWorkout('Monday')")
        await pg2.wait_for_selector('#workoutExercises .exercise')
        await fill_set(card(pg2, await pg2.evaluate("dayPlanForWeek('Monday',1).items[0].name")), 0, 50, 5)
        await pg2.click('#modalButtons >> text=Save session')
        await pg2.wait_for_timeout(600)
        ok('after logging a different day the app stays on it for this visit', await pg2.evaluate("selectedDay") == 'Monday' and await pg2.evaluate("state.lastLoggedDay.day") == 'Monday')
        await pg2.clock.set_fixed_time(wed)
        await pg2.goto(URL)
        await pg2.wait_for_timeout(1000)
        ok('…but the next time it opens, it is on today again', await pg2.evaluate("selectedDay") == 'Wednesday')
        await pg2.click('[data-day="Friday"]')
        await pg2.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
        ok('coming back to the app on the same day keeps the day you chose', await pg2.evaluate("selectedDay") == 'Friday')
        await pg2.clock.set_fixed_time(datetime(2026, 12, 3, 12, 0, 0, tzinfo=timezone.utc))
        await pg2.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
        await pg2.wait_for_timeout(200)
        ok('after midnight the open app moves to the new day (Thursday)', await pg2.evaluate("selectedDay") == 'Thursday' and 'Thursday session' in await pg2.text_content('#dayHeading'))
        await b.close()


asyncio.run(main())
print()
if FAILS:
    print(f'{len(FAILS)} check(s) FAILED')
    sys.exit(1)
print('All checks passed')
