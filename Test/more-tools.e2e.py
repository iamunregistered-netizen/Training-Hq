#!/usr/bin/env python3
"""End-to-end checks for the second batch in public/tools.js: warm-up sets, add-an-exercise, notes,
RPE suggestion, session timer, max-update offer, weekly review, exercise detail, backup nudge /
install, move-a-session.

    python3 tests/more-tools.e2e.py            # or CHROME=/path/to/chrome python3 ...
"""
import asyncio, http.server, json, os, socketserver, sys, threading
from datetime import datetime, timedelta, timezone
from pathlib import Path
from playwright.async_api import async_playwright

ROOT = Path(__file__).resolve().parent.parent
PUBLIC = ROOT / 'public'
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

STUBS = """
window.__beeps = 0; navigator.vibrate = () => true;
class FakeCtx { constructor(){ this.state='running'; this.currentTime=0; this.destination={}; }
  resume(){} createOscillator(){ return {type:'', frequency:{value:0}, connect(){}, start(){ window.__beeps++; }, stop(){}}; }
  createGain(){ return {gain:{setValueAtTime(){}, exponentialRampToValueAtTime(){}}, connect(){}}; } }
window.AudioContext = FakeCtx;
Object.defineProperty(navigator, 'wakeLock', {configurable: true, value: {request: async () => ({release: async () => {}, addEventListener() {}})}});
"""
SEED = r"""(rows) => { const p = active().name; state.logs = rows.map((r, i) => ({id: 'seed' + i, timestamp: new Date(r.date + 'T12:00:00').getTime(), date: r.date, day: r.day || 'Friday', week: r.week || 1, program: p, exercise: r.exercise, weight: r.weight, sets: 1, reps: r.reps, rpe: r.rpe || 0, sessionSec: r.sessionSec || 0, type: 'exercise', done: true})); save(); }"""


def launch_args():
    a = dict(args=['--no-sandbox'])
    if os.environ.get('CHROME'):
        a['executable_path'] = os.environ['CHROME']
    elif Path('/opt/pw-browsers/chromium-1243/chrome-linux64/chrome').exists():
        a['executable_path'] = '/opt/pw-browsers/chromium-1243/chrome-linux64/chrome'
    return a


def card(pg, name):
    return pg.locator(f'#workoutExercises .exercise[data-name="{name}"]')


async def open_workout(pg, day='Thursday'):
    await pg.evaluate("state.checklists = {}; save()")
    await pg.evaluate(f"openWorkout('{day}')")
    await pg.wait_for_selector('#workoutExercises .exercise')
    await pg.wait_for_timeout(150)


async def close_modal(pg):
    await pg.click('#closeModal')
    await pg.wait_for_timeout(150)


async def open_panels(pg, page_id):
    await pg.evaluate(f"document.querySelectorAll('#{page_id} details.compact-panel').forEach(d=>d.open=true)")


async def plan_names(pg, day, week=1):
    return await pg.evaluate(f"dayPlanForWeek('{day}',{week}).items.map(i=>i.name)")


async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch(**launch_args())
        ctx = await b.new_context(viewport={'width': 430, 'height': 900})
        await ctx.add_init_script(STUBS)
        pg = await ctx.new_page()
        errors = []
        pg.on('pageerror', lambda e: errors.append(str(e)))
        pg.on('console', lambda m: errors.append('console.error: ' + m.text) if m.type == 'error' and 'Failed to load resource' not in m.text else None)
        await pg.goto(URL)
        await pg.wait_for_timeout(1200)
        today = await pg.evaluate("localISODate()")
        ago = lambda n: (datetime.strptime(today, '%Y-%m-%d') - timedelta(days=n)).strftime('%Y-%m-%d')

        # ── 1. warm-up sets ────────────────────────────────────────────────────────────────────────────────
        await pg.evaluate("state.logs = []; state.settings = {}; save()")
        await open_workout(pg)
        cp = card(pg, 'Chest press')
        await cp.locator('.setrow [data-field=weight]').first.fill('100')
        await cp.locator('.setrow [data-field=reps]').first.fill('5')
        await cp.locator('[data-warm]').click()
        txt = await cp.locator('[data-warm-panel]').text_content()
        ok('warm-up for 100 kg × 5: bar, 50%, 70%, 85% and a heavy single',
           all(x in txt for x in ['20 kg × 8', '50 kg × 5', '70 kg × 3', '85 kg × 2', '92.5 kg × 1']), txt)
        ok('…each with plates per side', 'bar only' in txt and '15 per side' in txt and '25 + 5 + 2.5 per side' in txt, txt)
        ok('…and says warm-ups are not logged', 'not logged' in txt)
        await cp.locator('.setrow [data-field=weight]').first.fill('30')
        await cp.locator('.setrow [data-field=reps]').first.fill('10')
        txt = await cp.locator('[data-warm-panel]').text_content()
        ok('a light working weight gets a short ramp (no duplicate steps)', '20 kg × 8' in txt and '25 kg × 2' in txt and await pg.evaluate("THQ.warmupSets(30,10)") == [[20, 8], [25, 2]], txt)
        await cp.locator('.setrow [data-field=weight]').first.fill('20')
        ok('at or below the bar: no warm-up needed', 'no warm-up needed' in await cp.locator('[data-warm-panel]').text_content())
        ok('warmupSets is pure (60 kg × 8)', await pg.evaluate("THQ.warmupSets(60,8)") == [[20, 8], [30, 5], [42.5, 3], [50, 2]])

        # ── 2. add an exercise to the session ─────────────────────────────────────────────────────────────────
        await close_modal(pg)
        await open_workout(pg)
        plan_before = await plan_names(pg, 'Thursday')
        await pg.click('[data-addex-open]')
        await pg.fill('[data-addex-name]', 'Face pull'); await pg.fill('[data-addex-sets]', '4')
        await pg.click('[data-addex-go]')
        await pg.wait_for_timeout(200)
        fp = card(pg, 'Face pull')
        ok('an extra exercise appears as a full card with the chosen number of sets', await fp.count() == 1 and await fp.locator('.setrow').count() == 4)
        ok('…and gets the same tools (swap, plates, notes)', await fp.locator('[data-swap]').count() == 1 and await fp.locator('[data-plates]').count() == 1 and await fp.locator('[data-exnote]').count() == 1)
        await pg.click('[data-addex-open]'); await pg.fill('[data-addex-name]', 'face PULL'); await pg.click('[data-addex-go]')
        ok('adding the same exercise twice is refused', await card(pg, 'Face pull').count() == 1 and 'already' in (await pg.text_content('#toast')))
        ok('by default it is for this session only (plan unchanged)', await plan_names(pg, 'Thursday') == plan_before)
        await pg.fill('[data-addex-name]', 'Bicep curl'); await pg.check('[data-addex-plan]'); await pg.click('[data-addex-go]')
        await pg.wait_for_timeout(200)
        ok('"Also add to this week\'s plan" adds it to the plan', 'Bicep curl' in await plan_names(pg, 'Thursday'))
        await fp.locator('.setrow [data-field=weight]').first.fill('25'); await fp.locator('.setrow [data-field=reps]').first.fill('12')
        await fp.locator('[data-setcheck]').first.click()
        await pg.click('#modalButtons >> text=Save session')
        await pg.wait_for_timeout(500)
        ok('the extra exercise is logged', await pg.evaluate("state.logs.some(l=>l.exercise==='Face pull'&&l.weight===25&&l.reps===12)"))
        ok('…and joins the exercise library', await pg.evaluate("state.exerciseLibrary.includes('Face pull')"))
        await pg.evaluate("setDayPlan('Thursday',1,{...dayPlanForWeek('Thursday',1),items:dayPlanForWeek('Thursday',1).items.filter(i=>i.name!=='Bicep curl')});save()")

        # ── 3. persistent notes ──────────────────────────────────────────────────────────────────────────────────
        await open_workout(pg)
        cp = card(pg, 'Chest press')
        ok('the note box starts collapsed when there is no note', not await cp.locator('.exnote').evaluate("d=>d.open"))
        await cp.locator('.exnote summary').click()
        await cp.locator('[data-exnote]').fill('Left shoulder pinches below parallel')
        await cp.locator('[data-exnote]').press('Tab')
        ok('a note is saved when you leave the box', await pg.evaluate("state.exerciseNotes['chest press'].text") == 'Left shoulder pinches below parallel')
        ok('…and previewed in the summary', 'Left shoulder' in await cp.locator('.exnote summary').text_content())
        await close_modal(pg)
        await open_workout(pg)
        cp = card(pg, 'Chest press')
        ok('next session the note is already open with its text', await cp.locator('.exnote').evaluate("d=>d.open") and await cp.locator('[data-exnote]').input_value() == 'Left shoulder pinches below parallel')
        await cp.locator('[data-exnote]').fill('')
        await cp.locator('[data-exnote]').press('Tab')
        ok('clearing the box removes the note', await pg.evaluate("!('chest press' in (state.exerciseNotes||{}))"))
        await close_modal(pg)

        # ── 4. RPE-based suggestion ───────────────────────────────────────────────────────────────────────────────
        async def rpe_case(rpe):
            await pg.evaluate(SEED, [{'date': ago(3), 'exercise': 'Chest press', 'weight': 60, 'reps': 8, 'rpe': rpe}] * 3)
            await open_workout(pg)
            r = card(pg, 'Chest press').locator('.rpehint')
            res = (await r.count(), await r.get_attribute('class') if await r.count() else '', await r.text_content() if await r.count() else '')
            return res
        inc = await pg.evaluate("(()=>{const it=dayPlanForWeek('Thursday',1).items.find(i=>i.name==='Chest press');return Number(it.loadIncrementKg)||Number(state.rounding)||2.5})()")
        n, cls, txt = await rpe_case(7)
        ok('easy last session (RPE 7) suggests adding the increment', n == 1 and 'up' in cls and f'try {60 + inc:g} kg' in txt, txt)
        await card(pg, 'Chest press').locator('[data-use-weight]').click()
        ws = await card(pg, 'Chest press').evaluate("c=>[...c.querySelectorAll('.setrow [data-field=weight]')].map(i=>Number(i.value))")
        ok('"Use … kg" fills every set with the suggested weight', all(w == 60 + inc for w in ws), ws)
        await close_modal(pg)
        n, cls, txt = await rpe_case(9.5)
        ok('a grinder (RPE 9.5) says hold the weight', n == 1 and 'hold' in cls and 'hold 60 kg' in txt, txt)
        await close_modal(pg)
        n, cls, txt = await rpe_case(8.5)
        ok('a solid session (RPE 8.5) says repeat and aim for a rep more', n == 1 and 'same' in cls and 'repeat 60 kg' in txt, txt)
        await close_modal(pg)
        n, *_ = await rpe_case(0)
        ok('no RPE recorded: no suggestion', n == 0)
        await close_modal(pg)

        # ── 5. session timer ────────────────────────────────────────────────────────────────────────────────────────
        await pg.evaluate("state.logs = []; save()")
        await open_workout(pg)
        ok('the session bar waits for your first set', 'starts at your first set' in await pg.text_content('#sessMeta') and await pg.text_content('#sessTime') == '0:00')
        cp = card(pg, 'Chest press')
        for i in (0, 1):
            await cp.locator('.setrow [data-field=weight]').nth(i).fill('50'); await cp.locator('.setrow [data-field=reps]').nth(i).fill('10')
        await cp.locator('[data-setcheck]').nth(0).click()
        await pg.wait_for_timeout(1300)
        await cp.locator('[data-setcheck]').nth(1).click()
        await pg.wait_for_timeout(200)
        meta = await pg.text_content('#sessMeta')
        ok('it counts sets and the average gap between them', '2 sets done' in meta and 'avg' in meta, meta)
        ok('…and the clock runs', await pg.text_content('#sessTime') != '0:00')
        await pg.click('#modalButtons >> text=Save session')
        await pg.wait_for_timeout(500)
        ok('the session length is stored on the saved logs', await pg.evaluate("state.logs.length>0&&state.logs.every(l=>l.sessionSec>=1)"))

        # ── 6. offer to raise a max ──────────────────────────────────────────────────────────────────────────────────
        await pg.evaluate("state.logs = []; state.maxes['Front squat'] = 100; save()")
        await open_workout(pg)
        fs = card(pg, 'Front squat')
        await fs.locator('.setrow [data-field=weight]').first.fill('100'); await fs.locator('.setrow [data-field=reps]').first.fill('12')
        await fs.locator('[data-setcheck]').first.click()
        await pg.click('#modalButtons >> text=Save session')
        await pg.wait_for_timeout(500)
        ok('a 12-rep set is too unreliable to suggest a new max', 'Update your max' not in (await pg.text_content('#modalRoot') or ''))
        await pg.evaluate("state.logs = []; save()")
        await open_workout(pg)
        fs = card(pg, 'Front squat')
        await fs.locator('.setrow [data-field=weight]').first.fill('100'); await fs.locator('.setrow [data-field=reps]').first.fill('5')
        await fs.locator('[data-setcheck]').first.click()
        await pg.click('#modalButtons >> text=Save session')
        await pg.wait_for_selector('text=Update your max?')
        body = await pg.text_content('#modalRoot')
        ok('a strong 5-rep set offers to update the max with the estimate', 'Front squat' in body and '117.5' in body, body[:200])
        await pg.click('#modalButtons >> text=Not now')
        ok('"Not now" leaves the max alone', await pg.evaluate("state.maxes['Front squat']") == 100)
        await pg.evaluate("state.logs = []; save()")
        await open_workout(pg)
        fs = card(pg, 'Front squat')
        await fs.locator('.setrow [data-field=weight]').first.fill('100'); await fs.locator('.setrow [data-field=reps]').first.fill('5')
        await fs.locator('[data-setcheck]').first.click()
        await pg.click('#modalButtons >> text=Save session')
        await pg.wait_for_selector('text=Update your max?')
        await pg.click('#modalButtons >> text=Update selected')
        await pg.wait_for_timeout(300)
        ok('"Update selected" raises the max (so % loads follow)', await pg.evaluate("state.maxes['Front squat']") == 117.5)

        # ── 8. per-exercise detail ───────────────────────────────────────────────────────────────────────────────────
        await pg.evaluate(SEED, [{'date': ago(14), 'exercise': 'Chest press', 'weight': 60, 'reps': 8}] * 3 + [{'date': ago(7), 'exercise': 'Chest press', 'weight': 62.5, 'reps': 8}] * 3
                          + [{'date': ago(1), 'exercise': 'Chest press', 'weight': 65, 'reps': 8}] * 3 + [{'date': ago(1), 'exercise': 'Lat pulldown', 'weight': 50, 'reps': 10}])
        await pg.evaluate("navigate('progress')")
        await open_panels(pg, 'page-progress')
        await pg.locator('#recordsList details.record', has_text='Chest press').locator('summary').click()
        await pg.locator('[data-ex-detail="Chest press"]').click()
        await pg.wait_for_selector('.trendsvg')
        ok('exercise detail shows three trend charts', await pg.locator('.trendsvg polyline').count() == 3)
        ok('…and the recent sessions, newest first', await pg.locator('#modalRoot .plateline').count() == 3 and '65×8' in await pg.locator('#modalRoot .plateline').first.text_content())
        ok('…with summary tiles (heaviest, sessions)', '65' in await pg.locator('#modalRoot .reviewgrid').first.text_content())
        await close_modal(pg)
        await pg.locator('#recordsList details.record', has_text='Lat pulldown').locator('summary').click()
        await pg.locator('[data-ex-detail="Lat pulldown"]').click()
        ok('a one-session exercise explains that a trend needs two days', 'at least two days' in await pg.text_content('#modalRoot'))
        await close_modal(pg)

        # ── 9. backup nudge + install ──────────────────────────────────────────────────────────────────────────────────
        await pg.evaluate(SEED, [{'date': ago(n), 'exercise': 'Back squat', 'weight': 100, 'reps': 5} for n in (1, 3, 5, 8)])
        await pg.evaluate("localStorage.removeItem('trainingHQ_lastExport'); localStorage.removeItem('trainingHQ_syncKey'); state.settings = {}; save(); navigate('home')")
        await pg.wait_for_timeout(300)
        ok('after a few sessions with no backup, a banner asks you to back up', await pg.is_visible('#backupNudge') and 'not backed up yet' in await pg.text_content('#nudgeText'), await pg.text_content('#nudgeText'))
        await pg.click('#nudgeLater')
        ok('"Remind me in a week" hides it and snoozes', not await pg.is_visible('#backupNudge') and await pg.evaluate("state.settings.nudgeUntil>Date.now()"))
        await pg.evaluate("state.settings={}; localStorage.setItem('trainingHQ_lastExport', String(Date.now()-20*864e5)); THQ.updateBackupUI()")
        ok('an old backup (20 days) triggers it with the age', await pg.is_visible('#backupNudge') and '20 days' in await pg.text_content('#nudgeText'), await pg.text_content('#nudgeText'))
        await pg.evaluate("localStorage.setItem('trainingHQ_syncKey','abc'); THQ.updateBackupUI()")
        ok('with cross-device sync configured it does not nag', not await pg.is_visible('#backupNudge'))
        await pg.evaluate("localStorage.removeItem('trainingHQ_syncKey'); THQ.updateBackupUI()")
        async with pg.expect_download() as dl:
            await pg.click('#nudgeBackup')
        d = await dl.value
        ok('"Back up now" downloads a backup file', d.suggested_filename.startswith('training-hq-backup-'), d.suggested_filename)
        ok('…records the time and hides the banner', not await pg.is_visible('#backupNudge') and await pg.evaluate("Date.now()-Number(localStorage.getItem('trainingHQ_lastExport'))<5000"))
        await pg.evaluate("localStorage.setItem('trainingHQ_lastExport', String(Date.now()-30*864e5))")
        await pg.evaluate("navigate('settings')")
        await open_panels(pg, 'page-settings')
        async with pg.expect_download() as dl2:
            await pg.click('#exportJson')
        await dl2.value
        ok('the existing Backup & restore export button also records the time', await pg.evaluate("Date.now()-Number(localStorage.getItem('trainingHQ_lastExport'))<5000"))
        ok('Settings shows when you last backed up', 'Last backup' in await pg.text_content('#backupInfo') and '0 days ago' in await pg.text_content('#backupInfo'), await pg.text_content('#backupInfo'))
        ok('no Install button until the browser offers one', not await pg.is_visible('#installApp'))
        await pg.evaluate(r"""(()=>{const ev=new Event('beforeinstallprompt');ev.prompt=()=>{window.__installPrompted=true};ev.userChoice=Promise.resolve({outcome:'accepted'});window.dispatchEvent(ev)})()""")
        ok('when the browser offers installation, an Install button appears', await pg.is_visible('#installApp'))
        await pg.click('#installApp')
        await pg.wait_for_timeout(200)
        ok('…it triggers the install prompt and then hides', await pg.evaluate("window.__installPrompted===true") and not await pg.is_visible('#installApp'))
        sync_js = (PUBLIC / 'sync.js').read_text()
        ok('cross-device sync now carries tool settings, bodyweight, swaps, muscles and notes', all(k in sync_js for k in ['settings: state.settings', 'bodyLog: state.bodyLog', 'swaps: state.swaps', 'muscles: state.muscles', 'exerciseNotes: state.exerciseNotes']))

        ok('no page errors or console errors', not errors, errors)
        await ctx.close()

        # ── 7 + 10. weekly review and moving a session (clock fixed to Wednesday 2 Dec 2026) ───────────────────────────────────
        ctx2 = await b.new_context(viewport={'width': 430, 'height': 900})
        pg2 = await ctx2.new_page()
        errors2 = []
        pg2.on('pageerror', lambda e: errors2.append(str(e)))
        await pg2.clock.set_fixed_time(datetime(2026, 12, 2, 12, 0, 0, tzinfo=timezone.utc))
        await pg2.goto(URL)
        await pg2.wait_for_timeout(1200)
        ok('(clock check) today is Wednesday 2 Dec 2026', await pg2.evaluate("localISODate()") == '2026-12-02' and await pg2.evaluate("dayName(new Date())") == 'Wednesday')
        await pg2.evaluate(SEED, [
            {'date': '2026-11-16', 'day': 'Monday', 'exercise': 'Chest press', 'weight': 60, 'reps': 8},
            {'date': '2026-11-23', 'day': 'Monday', 'exercise': 'Chest press', 'weight': 70, 'reps': 5, 'sessionSec': 3600},
            {'date': '2026-11-23', 'day': 'Monday', 'exercise': 'Back squat', 'weight': 100, 'reps': 5, 'sessionSec': 3600},
            {'date': '2026-11-25', 'day': 'Wednesday', 'exercise': 'Back squat', 'weight': 100, 'reps': 5, 'sessionSec': 3600},
            {'date': '2026-11-30', 'day': 'Monday', 'exercise': 'Back squat', 'weight': 100, 'reps': 5},
        ])
        await pg2.evaluate("navigate('progress')")
        await open_panels(pg2, 'page-progress')
        tiles = lambda: pg2.evaluate("[...document.querySelectorAll('#weeklyReview .reviewgrid > div')].map(d=>d.textContent.replace(/\\s+/g,' ').trim())")
        t_now = await tiles()
        ok('this week so far: 1 session logged of those planned', t_now[0].startswith('1 /') and 'sessions' in t_now[0], t_now)
        missed = await pg2.evaluate("[...document.querySelectorAll('#weeklyReview .reviewmissed span')].map(s=>s.textContent.replace('Move…','').trim())")
        ok('only days that have already passed count as missed (Tuesday, not Thursday)', 'Tuesday' in missed and 'Thursday' not in missed and 'Monday' not in missed, missed)
        await pg2.select_option('#wrWeek', '2026-11-23')
        t_last = await tiles()
        ok('last week: 2 sessions, sets and volume with the change vs the week before', t_last[0].startswith('2 /') and t_last[1].startswith('3') and 't' in t_last[2], t_last)
        ok('…the average session length comes from the stored timer', '60 min' in t_last[3], t_last)
        ok('…and personal records set that week are listed', 'Chest press 70 kg × 5' in await pg2.text_content('#weeklyReview'))
        ok('…past weeks offer no "Move…" buttons', await pg2.locator('[data-review-move]').count() == 0)
        await pg2.select_option('#wrWeek', '2026-11-16')
        ok('a week with one session and no earlier history shows no PRs', 'Personal records' not in await pg2.text_content('#weeklyReview'))
        await pg2.select_option('#wrWeek', '2026-11-30')

        # move a session (from the review) — swap with a day that has a session
        tue0, sun0 = await plan_names(pg2, 'Tuesday'), await plan_names(pg2, 'Sunday')
        await pg2.locator('[data-review-move="Tuesday"]').click()
        await pg2.check('input[name=moveTarget][value="Sunday"]')
        await pg2.click('#modalButtons >> text=Move')
        await pg2.wait_for_timeout(250)
        ok('moving onto a day with a session swaps the two', await plan_names(pg2, 'Tuesday') == sun0 and await plan_names(pg2, 'Sunday') == tue0)
        ok('…and says so', 'Swapped' in await pg2.text_content('#toast'))
        await pg2.click('#toast .toast-action'); await pg2.wait_for_timeout(250)
        ok('Undo restores both days', await plan_names(pg2, 'Tuesday') == tue0 and await plan_names(pg2, 'Sunday') == sun0)

        # move to a rest day (from the plan page)
        await pg2.evaluate("setDayPlan('Sunday',1,{type:'',description:'',items:[]});save();navigate('program')")
        await pg2.wait_for_timeout(300)
        await pg2.locator('[data-moveday="Tuesday"]').click()
        ok('the Move dialog pre-selects a free day', await pg2.evaluate("document.querySelector('input[name=moveTarget]:checked').value") == 'Sunday')
        await pg2.click('#modalButtons >> text=Move')
        await pg2.wait_for_timeout(250)
        ok('moving to a rest day moves the session and leaves a rest day behind', await plan_names(pg2, 'Sunday') == tue0 and await plan_names(pg2, 'Tuesday') == [])
        ok('…the vacated day becomes a slim "Rest day" card', await pg2.evaluate("document.querySelector('[data-day-card=\"Tuesday\"]').classList.contains('rest')"))
        await pg2.click('#toast .toast-action'); await pg2.wait_for_timeout(250)
        ok('Undo brings the session back', await plan_names(pg2, 'Tuesday') == tue0 and await plan_names(pg2, 'Sunday') == [])

        # week 2 is derived — moving must persist there and leave week 1 alone
        await pg2.evaluate("active().week=2; state.week=2; save(); renderProgram()")
        await pg2.wait_for_timeout(250)
        mon2, sat2, mon1 = await plan_names(pg2, 'Monday', 2), await plan_names(pg2, 'Saturday', 2), await plan_names(pg2, 'Monday', 1)
        await pg2.locator('[data-moveday="Monday"]').click()
        await pg2.check('input[name=moveTarget][value="Saturday"]')
        await pg2.click('#modalButtons >> text=Move')
        await pg2.wait_for_timeout(250)
        ok('moving a session in a later (derived) week persists', await plan_names(pg2, 'Saturday', 2) == mon2 and await plan_names(pg2, 'Monday', 2) == sat2, await plan_names(pg2, 'Saturday', 2))
        ok('…without touching week 1', await plan_names(pg2, 'Monday', 1) == mon1)
        ok('no page errors', not errors2, errors2)
        await ctx2.close()

        # ── install tip on iPhone ──────────────────────────────────────────────────────────────────────────────────────────────
        ctx3 = await b.new_context(viewport={'width': 390, 'height': 800}, user_agent='Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1')
        pg3 = await ctx3.new_page()
        await pg3.goto(URL); await pg3.wait_for_timeout(1000)
        await pg3.evaluate("navigate('settings')")
        await open_panels(pg3, 'page-settings')
        ok('on iPhone (not installed) Settings explains Add to Home Screen', await pg3.is_visible('#iosTip') and 'Add to Home Screen' in await pg3.text_content('#iosTip'))
        await b.close()


asyncio.run(main())
print()
if FAILS:
    print(f'{len(FAILS)} check(s) FAILED')
    sys.exit(1)
print('All checks passed')
