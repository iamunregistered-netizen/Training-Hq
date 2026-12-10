#!/usr/bin/env python3
"""End-to-end checks for:
  1. the log is pre-filled with the most recent entry for each exercise (so next week starts from last week's numbers)
  2. pre-filled numbers can never be saved by accident
  3. choosing a date in the log shows what was saved on that date (or the most recent earlier entry)

    python3 tests/prefill-and-dates.e2e.py            # or CHROME=/path/to/chrome python3 ...
"""
import asyncio, http.server, os, socketserver, sys, threading
from datetime import datetime, timedelta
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


async def open_workout(pg, day='Thursday', week=None):
    if week:
        await pg.evaluate(f"active().week = {week}; state.week = {week}; window.viewedWeek = {week}; save()")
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
LOGS = "(a) => state.logs.filter(l => l.exercise === a[0] && (a[1] == null || l.week === a[1])).map(l => ({w: l.weight, r: l.reps, date: l.date, wk: l.week}))"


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

        # ── 1. next week starts from last week's numbers ─────────────────────────────────────────────────────────────
        await pg.evaluate("state.logs = []; state.checklists = {}; state.settings = {keepAwake: false}; save()")
        await open_workout(pg, week=1)
        plan_lat = await card(pg, 'Lat pulldown').evaluate(ROWS)
        plan_cp = await card(pg, 'Chest press').evaluate(ROWS)
        ok('with no history the boxes show the plan, with no pre-fill note', 'pre-filled' not in (await pg.text_content('#modalRoot')) and not any(r['on'] for r in plan_cp))
        await pg.fill('#logDate', ago(7))
        await fill_set(card(pg, 'Chest press'), 0, 77.5, 6, 8)
        await fill_set(card(pg, 'Chest press'), 1, 75, 7, 9)
        await fill_set(card(pg, 'Front squat'), 0, 100, 5)
        await save(pg)
        ok('(setup) week 1 logged 7 days ago: Chest press 2 sets, Front squat 1', len(await pg.evaluate(LOGS, ['Chest press', None])) == 2 and len(await pg.evaluate(LOGS, ['Front squat', None])) == 1)

        await pg.evaluate("state.settings = {keepAwake: false, prefillLast: false}; save()")
        await open_workout(pg, week=2)
        plan_lat2 = await card(pg, 'Lat pulldown').evaluate(ROWS)   # week 2's own plan, no pre-fill
        await pg.click('#closeModal')
        await pg.evaluate("state.settings = {keepAwake: false}; save()")
        await open_workout(pg, week=2)
        ok('(setup) the dialog is on week 2 with today\'s date', await pg.input_value('#logWeek') == '2' and await pg.input_value('#logDate') == today)
        rows = await card(pg, 'Chest press').evaluate(ROWS)
        ok('next week\'s boxes are pre-filled with last week\'s numbers, set by set', rows[0]['w'] == '77.5' and rows[0]['r'] == '6' and rows[1]['w'] == '75' and rows[1]['r'] == '7', rows)
        ok('…a set that was not logged last time reuses the last set\'s numbers', rows[2]['w'] == '75' and rows[2]['r'] == '7', rows)
        ok('…RPE is left blank and nothing is ticked', all(r['rpe'] == '' and not r['on'] for r in rows), rows)
        ok('…other exercises use their own history', (await card(pg, 'Front squat').evaluate(ROWS))[0]['w'] == '100')
        ok('…exercises with no history keep that week\'s plan boxes', await card(pg, 'Lat pulldown').evaluate(ROWS) == plan_lat2)
        ok('…and a note explains the pre-fill', 'pre-filled with your most recent entry' in await pg.text_content('.prefillnote'))

        # ── 2. pre-filled numbers are not saved by accident ──────────────────────────────────────────────────────────────
        n_before = await pg.evaluate("state.logs.length")
        await pg.click('#modalButtons >> text=Save session')
        await pg.wait_for_timeout(400)
        ok('pressing Save without ticking or editing anything logs nothing', await pg.evaluate("state.logs.length") == n_before and 'Enter a weight' in await pg.text_content('#toast'))
        await fill_set(card(pg, 'Chest press'), 0)  # tick set 1 only
        await pg.fill('#logDate', ago(2))
        await pg.wait_for_selector('[data-date-prompt]')
        await pg.click('[data-date-keep]')
        await pg.click('#modalButtons >> text=Save session')
        await pg.wait_for_timeout(500)
        wk2 = await pg.evaluate(LOGS, ['Chest press', 2])
        ok('ticking one pre-filled set logs just that set, with the pre-filled numbers', len(wk2) == 1 and wk2[0]['w'] == 77.5 and wk2[0]['r'] == 6 and wk2[0]['date'] == ago(2), wk2)
        ok('…the other pre-filled sets were not logged', len(await pg.evaluate(LOGS, ['Front squat', 2])) == 0)

        # editing one box (nothing ticked) logs only that row
        await open_workout(pg, week=3)
        rows = await card(pg, 'Chest press').evaluate(ROWS)
        ok('week 3 starts from the most recent entry (week 2, two days ago: 77.5 × 6 for every set)', all(r['w'] == '77.5' and r['r'] == '6' for r in rows), rows)
        await card(pg, 'Chest press').locator('.setrow').nth(1).locator('[data-field=weight]').fill('80')
        await save(pg)
        wk3 = await pg.evaluate(LOGS, ['Chest press', 3])
        ok('editing a single pre-filled box logs only that set', len(wk3) == 1 and wk3[0]['w'] == 80, wk3)

        # ── what is new: the app already copied *last week's* numbers; this uses your most recent entry whatever week/day ──────
        seed = r"""(a) => { const p = active().name; state.logs = [0, 1, 2].map(i => ({id: 'seed-' + i, timestamp: Date.now(), date: a.date, day: a.day, week: a.week, program: p, exercise: 'Chest press', weight: 77.5, sets: 1, reps: 6, rpe: 0, type: 'exercise', done: true})); state.checklists = {}; save(); }"""
        # (a) a week was skipped: logged in week 1, opening week 4
        await pg.evaluate("state.settings = {keepAwake: false}; save()")
        await pg.evaluate(seed, {'date': ago(20), 'day': 'Thursday', 'week': 1})
        await open_workout(pg, week=4)
        rows = await card(pg, 'Chest press').evaluate(ROWS)
        ok('after a skipped week, the boxes still start from your most recent entry', all(r['w'] == '77.5' and r['r'] == '6' for r in rows), rows)
        n_gap = await pg.evaluate("state.logs.length")
        await pg.click('#modalButtons >> text=Save session')
        await pg.wait_for_timeout(400)
        ok('…and pressing Save on those untouched pre-filled boxes logs nothing', await pg.evaluate("state.logs.length") == n_gap and 'Enter a weight' in await pg.text_content('#toast'))
        await fill_set(card(pg, 'Chest press'), 1)  # tick only the second pre-filled set
        await save(pg)
        gap = [l for l in await pg.evaluate(LOGS, ['Chest press', 4])]
        ok('…while ticking a set logs exactly that set with the pre-filled numbers', len(gap) == 1 and gap[0]['w'] == 77.5 and gap[0]['r'] == 6, gap)
        await pg.evaluate("state.logs = state.logs.filter(l => l.week !== 4); save()")
        await pg.evaluate(seed, {'date': ago(20), 'day': 'Thursday', 'week': 1})
        # (b) the last entry was logged under a different weekday
        await pg.evaluate(seed, {'date': ago(6), 'day': 'Friday', 'week': 3})
        await open_workout(pg, week=4)
        rows = await card(pg, 'Chest press').evaluate(ROWS)
        ok('…even when it was logged on a different weekday', all(r['w'] == '77.5' for r in rows), rows)
        await pg.click('#closeModal')
        # (c) with the setting off the app keeps its older, narrower behaviour (previous week + same day only)
        await pg.evaluate("state.settings = {keepAwake: false, prefillLast: false}; save()")
        await open_workout(pg, week=4)
        rows = await card(pg, 'Chest press').evaluate(ROWS)
        ok('with the setting off, those two cases fall back to the plan', await pg.locator('.exercise[data-prefilled]').count() == 0 and await pg.locator('.prefillnote').count() == 0 and all(r['w'] != '77.5' for r in rows), rows)
        await pg.click('#closeModal')
        # (d) when last week was logged on the same day, both behaviours agree
        await pg.evaluate(seed, {'date': ago(6), 'day': 'Thursday', 'week': 3})
        await open_workout(pg, week=4)
        ok('when last week was logged on the same day the boxes match either way', all(r['w'] == '77.5' for r in await card(pg, 'Chest press').evaluate(ROWS)))
        await pg.click('#closeModal')
        await pg.evaluate("state.settings = {keepAwake: false}; save(); navigate('settings')")
        await pg.evaluate("document.querySelectorAll('#page-settings details.compact-panel').forEach(d=>d.open=true)")
        ok('the Settings switch is on by default', await pg.is_checked('#toolPrefill'))
        await pg.uncheck('#toolPrefill'); await pg.click('#saveTools')
        ok('…and can be turned off and saved', await pg.evaluate("THQ.cfg().prefillLast") is False)
        await pg.check('#toolPrefill'); await pg.click('#saveTools')
        ok('…and back on', await pg.evaluate("THQ.cfg().prefillLast") is True)
        await pg.evaluate("navigate('home')")

        # ── treadmill: never pre-filled (it would be logged), one tap instead ───────────────────────────────────────────────
        run = await pg.evaluate(r"""(() => { for (const d of PLAN_DAYS) { const it = (dayPlanForWeek(d, 1).items || []).find(i => /treadmill|aerobic run/i.test(i.name)); if (it) return {day: d, name: it.name}; } return null; })()""")
        ok('(setup) the default program has a run exercise', run is not None, run)
        if run:
            await pg.evaluate(r"""(a) => { const p = active().name; state.logs = [{id: 'run1-0', timestamp: Date.now(), date: a.date, day: a.day, week: 1, program: p, exercise: a.name, weight: 0, sets: 1, reps: 1, duration: 25, distance: 4.2, speed: 10.1, incline: 0, type: 'exercise', done: true}]; state.checklists = {}; save(); }""", {'date': ago(5), 'day': run['day'], 'name': run['name']})
            await open_workout(pg, run['day'], week=2)
            rc = card(pg, run['name'])
            vals = [await rc.locator(f'[data-runfield={k}]').input_value() for k in ('duration', 'distance', 'speed')]
            ok('treadmill boxes stay empty (so a run is never logged by accident)', vals == ['', '', ''], vals)
            ok('…but the last run is shown with a one-tap fill', '25 min' in await rc.locator('.lasttime').text_content() and '4.2 km' in await rc.locator('.lasttime').text_content())
            n_runs = await pg.evaluate("state.logs.length")
            await pg.click('#modalButtons >> text=Save session')
            await pg.wait_for_timeout(400)
            ok('saving without entering a run logs nothing', await pg.evaluate("state.logs.length") == n_runs)
            await rc.locator('[data-use-last-run]').click()
            vals = [await rc.locator(f'[data-runfield={k}]').input_value() for k in ('duration', 'distance', 'speed')]
            ok('"Use these" fills duration, distance and speed', vals == ['25', '4.2', '10.1'], vals)
            await pg.click('#closeModal')

        # ── 3. the date box ─────────────────────────────────────────────────────────────────────────────────────────────────────
        await pg.evaluate("state.logs = []; state.checklists = {}; active().week = 1; state.week = 1; window.viewedWeek = 1; save()")
        await open_workout(pg, week=1)
        await pg.fill('#logDate', ago(10))
        await fill_set(card(pg, 'Chest press'), 0, 70, 5)
        await save(pg)
        await open_workout(pg, week=1)
        ok('(setup) the first session reloads on reopen', await pg.input_value('#logDate') == ago(10) and (await card(pg, 'Chest press').evaluate(ROWS))[0]['w'] == '70')
        await pg.fill('#logDate', ago(3))
        rows = await card(pg, 'Chest press').evaluate(ROWS)
        ok('moving to a date with nothing saved pre-fills from the entry before it', rows[0]['w'] == '70' and rows[0]['r'] == '5' and not rows[0]['on'], rows)
        await fill_set(card(pg, 'Chest press'), 0, 72.5, 5)
        await save(pg)
        ok('(setup) a second session is saved on a different date', sorted({l['date'] for l in await pg.evaluate(LOGS, ['Chest press', None])}) == sorted([ago(10), ago(3)]))

        await open_workout(pg, week=1)
        ok('opening shows the most recent saved session', await pg.input_value('#logDate') == ago(3) and (await card(pg, 'Chest press').evaluate(ROWS))[0]['w'] == '72.5')
        await pg.fill('#logDate', ago(10))
        rows = await card(pg, 'Chest press').evaluate(ROWS)
        ok('choosing an earlier date shows the numbers saved on that date, ticked', rows[0] == {'w': '70', 'r': '5', 'rpe': '', 'on': True}, rows)
        ok('…with a note naming that date', fmt_ok(await pg.text_content('.restorenote'), ago(10)) )
        await pg.fill('#logDate', ago(1))
        rows = await card(pg, 'Chest press').evaluate(ROWS)
        ok('choosing a date with nothing saved shows the most recent earlier entry instead', rows[0]['w'] == '72.5' and not rows[0]['on'], rows)
        await pg.fill('#logDate', ago(3))
        ok('…and going back shows that date again', (await card(pg, 'Chest press').evaluate(ROWS))[0] == {'w': '72.5', 'r': '5', 'rpe': '', 'on': True})
        ok('old notes never pile up (one at a time)', await pg.locator('.restorenote').count() == 1)

        # unsaved numbers are protected
        await card(pg, 'Chest press').locator('.setrow').nth(0).locator('[data-field=weight]').fill('90')
        await pg.fill('#logDate', ago(10))
        ok('with unsaved numbers, a date change asks before replacing them', await pg.locator('[data-date-prompt]').count() == 1 and (await card(pg, 'Chest press').evaluate(ROWS))[0]['w'] == '90')
        await pg.click('[data-date-keep]')
        ok('"Keep what I typed" leaves the boxes alone', await pg.locator('[data-date-prompt]').count() == 0 and (await card(pg, 'Chest press').evaluate(ROWS))[0]['w'] == '90')
        await pg.fill('#logDate', ago(3))
        await pg.fill('#logDate', ago(10))
        await pg.click('[data-date-load]')
        await pg.wait_for_timeout(200)
        ok('"Load that date" replaces them with that date\'s saved numbers', (await card(pg, 'Chest press').evaluate(ROWS))[0]['w'] == '70' and await pg.locator('[data-date-prompt]').count() == 0)
        n10 = len([l for l in await pg.evaluate(LOGS, ['Chest press', None]) if l['date'] == ago(10)])
        await save(pg)
        ok('saving after switching dates replaces that date\'s session (no duplicates)', len([l for l in await pg.evaluate(LOGS, ['Chest press', None]) if l['date'] == ago(10)]) == n10 == 1)

        # a date saved under another week brings that week with it
        await pg.evaluate(r"""(d) => { const p = active().name; state.logs.push({id: 'wk2-0', timestamp: Date.now(), date: d, day: 'Thursday', week: 2, program: p, exercise: 'Chest press', weight: 85, sets: 1, reps: 4, rpe: 0, type: 'exercise', done: true}); save(); }""", ago(2))
        await open_workout(pg, week=1)
        await pg.fill('#logDate', ago(2))
        ok('choosing a date saved under another week switches the week box to match', await pg.input_value('#logWeek') == '2' and (await card(pg, 'Chest press').evaluate(ROWS))[0]['w'] == '85')
        await card(pg, 'Chest press').locator('.setrow').nth(0).locator('[data-field=weight]').fill('87.5')
        await save(pg)
        wk = await pg.evaluate(LOGS, ['Chest press', 2])
        ok('…and saving updates that week-2 entry rather than adding another', len(wk) == 1 and wk[0]['w'] == 87.5, wk)

        # cards you removed or added survive a date change
        await open_workout(pg, week=1)
        await card(pg, 'Lat pulldown').locator('[data-remove-ex]').click()
        await pg.click('[data-addex-open]'); await pg.fill('[data-addex-name]', 'Face pull'); await pg.click('[data-addex-go]')
        await pg.fill('#logDate', ago(1))
        ok('an exercise you removed stays removed after changing the date', await card(pg, 'Lat pulldown').count() == 0)
        ok('…and one you added stays', await card(pg, 'Face pull').count() == 1)
        ok('…while the rest are rebuilt and working', await card(pg, 'Chest press').locator('[data-plates]').count() == 1 and await card(pg, 'Chest press').locator('[data-swap]').count() == 1)
        await pg.click('#closeModal')

        ok('no page errors or console errors', not errors, errors)
        await b.close()


def fmt_ok(text, iso):
    d = datetime.strptime(iso, '%Y-%m-%d')
    return str(d.day) in (text or '') and 'Showing the numbers you saved' in (text or '')


asyncio.run(main())
print()
if FAILS:
    print(f'{len(FAILS)} check(s) FAILED')
    sys.exit(1)
print('All checks passed')
