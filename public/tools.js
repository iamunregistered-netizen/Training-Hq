/* Training HQ — workout & progress tools.
 *
 * Loaded after app.js. It extends the app by wrapping a few of its functions
 * (openWorkout, saveWorkout, closeModal, renderProgram, renderProgress, renderSettings)
 * so the large render functions in app.js stay untouched.
 *
 *  1. "Last time" values per exercise (+ one-tap "Use these")
 *  2. Floating rest timer with default rest, +/-15s, sound and vibration
 *  3. Screen wake lock while a workout is open
 *  4. Plate calculator (per-side plates) + settings
 *  5. Swap an exercise for today, or in the plan
 *  6. Smarter personal records (heaviest, est. 1RM, rep bests) + "NEW PR" on save
 *  7. Training calendar heatmap + week streaks
 *  8. Volume by muscle group
 *  9. Bodyweight log + chart
 * 10. Deload copy of a week
 */
(function () {
  'use strict';

  /* ───────────── helpers ───────────── */
  const $ = id => document.getElementById(id);
  const num = x => Number(x) || 0;
  const r1 = x => Math.round(x * 10) / 10;
  const r2 = x => Math.round(x * 100) / 100;
  const norm = s => String(s || '').trim().toLowerCase();
  const pad = n => String(n).padStart(2, '0');
  const ymd = d => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  const parseYmd = s => { const [y, m, d] = String(s).split('-').map(Number); return new Date(y, (m || 1) - 1, d || 1, 12); };
  const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
  const mondayOf = d => addDays(d, -((d.getDay() + 6) % 7));
  const fmtDate = s => { try { return parseYmd(s).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' }); } catch (e) { return s; } };
  const noon = () => { const t = new Date(); t.setHours(12, 0, 0, 0); return t; };

  const DEFAULT_CFG = { barKg: 20, plates: [25, 20, 15, 10, 5, 2.5, 1.25], defaultRest: 90, keepAwake: true, sound: true, prefillLast: true };
  const cfg = () => ({ ...DEFAULT_CFG, ...(state.settings || {}) });
  const logWeek = () => Math.max(1, Math.min(programWeekCount(), Number($('logWeek')?.value) || activeWeek()));
  const logDateValue = () => $('logDate')?.value || localISODate();

  /* ───────────── 4. plate calculator ───────────── */
  function plateBreakdown(total, bar, plates) {
    total = num(total);
    if (!(total > 0)) return null;
    const side = (total - bar) / 2;
    if (side < -1e-9) return { below: true };
    let rem = r2(side);
    const used = [];
    [...plates].filter(p => p > 0).sort((a, b) => b - a).forEach(p => {
      while (rem >= p - 1e-9) { used.push(p); rem = r2(rem - p); }
    });
    return { used, rem, loaded: r2(bar + 2 * (side - rem)) };
  }
  function fmtPlates(used) {
    if (!used.length) return 'bar only';
    const m = new Map();
    used.forEach(p => m.set(p, (m.get(p) || 0) + 1));
    return [...m].map(([p, n]) => (n > 1 ? n + '×' + p : String(p))).join(' + ');
  }
  function plateLine(w) {
    const c = cfg();
    const b = plateBreakdown(w, c.barKg, c.plates);
    if (!b) return '';
    if (b.below) return `<div class="plateline"><strong>${w} kg</strong> <span class="muted">lighter than the ${c.barKg} kg bar</span></div>`;
    return `<div class="plateline"><strong>${w} kg</strong> → ${fmtPlates(b.used)} <span class="muted">per side</span>${b.rem > 0 ? ` <span class="platewarn">closest loadable: ${b.loaded} kg</span>` : ''}</div>`;
  }
  function refreshPlatePanel(card) {
    const panel = card?.querySelector('[data-plate-panel]');
    if (!panel || panel.classList.contains('hidden')) return;
    const ws = [...new Set([...card.querySelectorAll('.setrow [data-field=weight]')].map(i => num(i.value)).filter(w => w > 0))].sort((a, b) => a - b);
    const c = cfg();
    panel.innerHTML = ws.length
      ? `<div class="muted small">Bar ${c.barKg} kg · plates ${c.plates.join(', ')}</div>` + ws.map(plateLine).join('')
      : '<div class="muted small">Enter a weight to see the plates.</div>';
  }

  /* ───────────── 2. rest timer (floating) ───────────── */
  const rest = { end: 0, total: 0, iv: 0, hideT: 0, label: '' };
  let audioCtx = null;
  function prepAudio() {
    if (!cfg().sound) return;
    try {
      const C = window.AudioContext || window.webkitAudioContext;
      if (!C) return;
      audioCtx = audioCtx || new C();
      if (audioCtx.state === 'suspended') audioCtx.resume();
    } catch (e) { /* audio is optional */ }
  }
  function beep() {
    if (!cfg().sound) return;
    try {
      prepAudio();
      if (!audioCtx) return;
      const t = audioCtx.currentTime;
      [0, 0.22].forEach(off => {
        const o = audioCtx.createOscillator(), g = audioCtx.createGain();
        o.type = 'sine';
        o.frequency.value = off ? 1175 : 880;
        g.gain.setValueAtTime(0.0001, t + off);
        g.gain.exponentialRampToValueAtTime(0.3, t + off + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, t + off + 0.4);
        o.connect(g); g.connect(audioCtx.destination);
        o.start(t + off); o.stop(t + off + 0.45);
      });
    } catch (e) { /* audio is optional */ }
  }
  function restEl() {
    let el = $('restPill');
    if (el) return el;
    el = document.createElement('div');
    el.id = 'restPill';
    el.className = 'restpill hidden';
    el.setAttribute('role', 'timer');
    el.innerHTML = '<div class="restpill-main"><span class="restpill-label"></span><strong class="restpill-time"></strong></div>' +
      '<div class="restpill-actions"><button type="button" data-rest-adj="-15" aria-label="15 seconds less">−15</button><button type="button" data-rest-adj="15" aria-label="15 seconds more">＋15</button><button type="button" data-rest-skip>Skip</button></div>' +
      '<div class="restpill-bar"><i></i></div>';
    document.body.appendChild(el);
    el.querySelectorAll('[data-rest-adj]').forEach(b => b.onclick = () => {
      const d = Number(b.dataset.restAdj);
      rest.end = Math.max(Date.now(), rest.end) + d * 1000;
      rest.total = Math.max(1, rest.total + d);
      el.classList.remove('done');
      clearTimeout(rest.hideT);
      if (!rest.iv) rest.iv = setInterval(tickRest, 250);
      tickRest();
    });
    el.querySelector('[data-rest-skip]').onclick = stopRest;
    return el;
  }
  function tickRest() {
    const el = restEl();
    const left = Math.max(0, Math.ceil((rest.end - Date.now()) / 1000));
    el.querySelector('.restpill-time').textContent = left ? formatTimer(left) : 'Go!';
    el.querySelector('.restpill-bar i').style.width = (rest.total ? Math.min(100, 100 * (1 - left / rest.total)) : 100) + '%';
    if (left <= 0) {
      clearInterval(rest.iv); rest.iv = 0;
      el.classList.add('done');
      beep();
      if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
      clearTimeout(rest.hideT);
      rest.hideT = setTimeout(stopRest, 6000);
    }
  }
  function startRest(seconds, label) {
    seconds = Math.max(1, Math.round(num(seconds)));
    const el = restEl();
    clearInterval(rest.iv); clearTimeout(rest.hideT);
    rest.total = seconds; rest.end = Date.now() + seconds * 1000; rest.label = label || '';
    el.querySelector('.restpill-label').textContent = 'Rest' + (label ? ' · ' + label : '');
    el.classList.remove('hidden', 'done');
    document.body.classList.add('has-restpill'); // reserves room so the pill never covers the Save button
    rest.iv = setInterval(tickRest, 250);
    tickRest();
  }
  function stopRest() {
    clearInterval(rest.iv); clearTimeout(rest.hideT);
    rest.iv = 0; rest.end = 0;
    $('restPill')?.classList.add('hidden');
    document.body.classList.remove('has-restpill');
  }

  /* ───────────── 3. wake lock ───────────── */
  let wake = null;
  async function syncWake() {
    const want = cfg().keepAwake && !document.hidden && !!$('workoutExercises');
    try {
      if (want && !wake && navigator.wakeLock) {
        wake = await navigator.wakeLock.request('screen');
        if (wake && wake.addEventListener) wake.addEventListener('release', () => { wake = null; });
      } else if (!want && wake) {
        const w = wake; wake = null;
        await w.release();
      }
    } catch (e) { wake = null; }
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) syncWake(); });

  /* ───────────── 1. last time ───────────── */
  function lastSession(exercise, before) {
    const key = norm(exercise);
    const had = l => norm(l.exercise) === key && (num(l.weight) > 0 || num(l.reps) > 0 || num(l.metricValue) > 0);
    let date = '';
    for (const l of state.logs || []) { if (l.date && l.date < before && had(l) && l.date > date) date = l.date; }
    if (!date) return null;
    return { date, sets: (state.logs || []).filter(l => l.date === date && had(l)) };
  }
  function fmtSet(l) {
    const w = num(l.weight), reps = num(l.reps), m = num(l.metricValue);
    if (reps > 0) return (w > 0 ? r2(w) + '×' : '') + reps;
    if (m > 0) return (w > 0 ? r2(w) + 'kg · ' : '') + m + (l.metricUnit ? ' ' + l.metricUnit : '');
    return r2(w) + ' kg';
  }
  function useLastValues(card) {
    const last = lastSession(card.dataset.name, logDateValue());
    if (!last || !last.sets.length) return;
    card.querySelectorAll('.setrow').forEach((row, i) => {
      const src = last.sets[Math.min(i, last.sets.length - 1)];
      const set = (sel, v) => { const inp = row.querySelector(sel); if (inp && v > 0) { inp.value = v; inp.dispatchEvent(new Event('input', { bubbles: true })); } };
      set('[data-field=weight]', num(src.weight));
      set('[data-field=reps]', num(src.reps));
      set('[data-field=metric]', num(src.metricValue));
    });
    toast('Filled from ' + fmtDate(last.date));
  }

  /* ───────────── 5. swap ───────────── */
  const swapKey = (program, week, day, name) => [program, week, day, norm(name)].join('|');
  function ensureLibraryDatalist() {
    let dl = $('thqLibrary');
    if (!dl) { dl = document.createElement('datalist'); dl.id = 'thqLibrary'; document.body.appendChild(dl); }
    dl.innerHTML = (state.exerciseLibrary || []).map(x => `<option value="${esc(x)}">`).join('');
  }
  // Re-creates what openWorkout binds per card, for a card that was swapped in place.
  function bindWorkoutCard(card) {
    const head = card.querySelector('.exercisehead');
    if (head && !head.querySelector('[data-log-drag-handle]')) head.insertAdjacentHTML('afterbegin', '<button type="button" class="logdraghandle" data-log-drag-handle aria-label="Drag to reorder exercise" title="Hold and drag to reorder">☷</button>');
    card.querySelectorAll('[data-addset]').forEach(b => b.onclick = () => {
      const n = card.querySelectorAll('.setrow').length + 1;
      card.querySelector('.setrows').insertAdjacentHTML('beforeend', card.dataset.unitType && card.dataset.unitType !== 'reps'
        ? metricRowHTML(n, Number(card.dataset.suggest) || 0, '', card.dataset.unitLabel || 'value')
        : setRowHTML(n, Number(card.dataset.suggest) || 0, 1, !!card.querySelector('[data-field="reps"]')));
      bindSetRows(card);
    });
    card.querySelectorAll('[data-remove-ex]').forEach(b => b.onclick = () => card.remove());
    bindSetRows(card); bindExerciseTimers(card);
    card.classList.toggle('is-expanded', !card.classList.contains('exercise-done'));
    const collapse = card.querySelector('[data-collapse-ex]');
    if (collapse) collapse.onclick = () => {
      card.classList.toggle('is-expanded');
      card.classList.toggle('is-collapsed', !card.classList.contains('is-expanded'));
      collapse.textContent = card.classList.contains('is-expanded') ? 'Minimise' : 'Expand';
    };
    card.classList.toggle('is-collapsed', !card.classList.contains('is-expanded'));
    const photo = card.querySelector('[data-photo-note]');
    if (photo) photo.onchange = () => {
      const f = photo.files?.[0], label = card.querySelector('[data-photo-status]');
      if (label) label.textContent = f ? f.name + ' · ready to save' : 'Attach a photo for this exercise';
    };
    const cb = card.querySelector('[data-exdone]');
    if (cb) cb.addEventListener('change', () => {
      setExerciseChecked(activeWorkout.program, logWeek(), activeWorkout.day, card.dataset.name, cb.checked);
      card.classList.toggle('exercise-done', cb.checked);
      card.classList.toggle('is-expanded', !cb.checked);
      card.classList.toggle('is-collapsed', cb.checked);
      if (collapse) collapse.textContent = cb.checked ? 'Expand' : 'Minimise';
    });
  }
  function doSwap(card, newName, mode) {
    const items = activeWorkout.items, cur = card.dataset.name;
    const idx = items.findIndex(it => it.name === cur);
    if (idx < 0) return null;
    const original = card.dataset.swappedFrom || cur;
    const week = logWeek(), day = activeWorkout.day, prog = activeWorkout.program;
    const key = swapKey(prog, week, day, original);
    state.swaps = state.swaps || {};
    let item = { ...items[idx] };
    if (mode === 'restore') {
      const planItem = (dayPlanForWeek(day, week)?.items || []).find(x => norm(x.name) === norm(original));
      item = { ...(planItem || item), name: original };
      delete item.swappedFrom;
      delete state.swaps[key];
      save();
    } else {
      const name = String(newName || '').trim();
      if (!name) { toast('Choose or type an exercise'); return null; }
      if (norm(name) === norm(cur)) { toast('That is already the exercise'); return null; }
      if (mode === 'today') { state.swaps[key] = name; item.swappedFrom = original; }
      else if (mode === 'plan') {
        const plan = mutableDayPlan(day, week);
        const t = (plan.items || []).find(x => norm(x.name) === norm(original));
        if (t) t.name = name;
        delete state.swaps[key];
        delete item.swappedFrom;
      } else if (mode === 'stored') item.swappedFrom = original;
      item.name = name;
      if (!(state.exerciseLibrary || []).some(x => norm(x) === norm(name))) state.exerciseLibrary.push(name);
      if (mode !== 'stored') save();
    }
    items[idx] = item;
    const tpl = document.createElement('template');
    tpl.innerHTML = workoutItemHTML(item, idx).trim();
    const nc = tpl.content.firstElementChild;
    if (item.swappedFrom) nc.dataset.swappedFrom = item.swappedFrom;
    card.replaceWith(nc);
    bindWorkoutCard(nc);
    if (mode !== 'stored') {
      enhanceCard(nc);
      toast(mode === 'restore' ? 'Restored ' + item.name : mode === 'plan' ? 'Plan updated: now ' + item.name : 'Swapped for today: ' + item.name);
    }
    return nc;
  }
  function toggleSwapPanel(card) {
    const p = card.querySelector('[data-swap-panel]');
    if (!p) return;
    if (!p.classList.contains('hidden')) { p.classList.add('hidden'); return; }
    ensureLibraryDatalist();
    p.innerHTML = `<div class="swapbox"><label>Swap <strong>${esc(card.dataset.name)}</strong> for…</label>` +
      '<input type="text" data-swap-name list="thqLibrary" placeholder="Type or pick an exercise" autocomplete="off">' +
      '<div class="btnrow"><button type="button" class="btn primary" data-swap-go="today">Swap for today</button>' +
      '<button type="button" class="btn" data-swap-go="plan" title="Renames this exercise in the plan for this week">Swap &amp; update plan</button>' +
      (card.dataset.swappedFrom ? `<button type="button" class="btn ghost" data-swap-go="restore">↩ Restore ${esc(card.dataset.swappedFrom)}</button>` : '') +
      '<button type="button" class="btn ghost" data-swap-go="cancel">Cancel</button></div></div>';
    p.classList.remove('hidden');
    p.querySelector('input').focus();
  }

  /* ───────────── workout modal wiring ───────────── */
  function enhanceCard(card) {
    if (card.dataset.thq) return;
    card.dataset.thq = '1';
    const head = card.querySelector('.exercisehead');
    const actions = card.querySelector('.exercisehead > div:last-child');
    if (actions && !actions.querySelector('[data-swap]')) actions.insertAdjacentHTML('afterbegin', '<button type="button" class="btn ghost" data-swap aria-label="Swap exercise" title="Swap this exercise">⇄</button>');
    if (head) head.insertAdjacentHTML('afterend', '<div class="swappanel hidden" data-swap-panel></div>');
    if (card.dataset.swappedFrom) {
      const pres = card.querySelector('.prescription');
      if (pres) pres.insertAdjacentHTML('beforeend', ` · <span class="swapped-tag">swapped for ${esc(card.dataset.swappedFrom)}</span>`);
    }
    // persistent per-exercise note (cue / setup / injury)
    const note = (state.exerciseNotes || {})[norm(card.dataset.name)];
    const noteText = note && note.text ? note.text : '';
    (card.querySelector('[data-swap-panel]') || head)?.insertAdjacentHTML('afterend',
      `<details class="exnote"${noteText ? ' open' : ''}><summary>📝 Note<span class="exnote-preview">${noteText ? ': ' + esc(noteText.slice(0, 48)) : ''}</span></summary><textarea data-exnote rows="2" maxlength="400" placeholder="Cue, setup or injury note — shown every time you do this exercise">${esc(noteText)}</textarea></details>`);
    if (card.dataset.run === '1') {
      const lr = lastRun(card.dataset.name, logDateValue());
      const at = card.querySelector('[data-runfield]')?.closest('.formgrid');
      if (lr && at) {
        const l = lr.log, bits = [num(l.duration) > 0 && l.duration + ' min', num(l.distance) > 0 && l.distance + ' km', num(l.speed) > 0 && l.speed + ' km/h', num(l.incline) > 0 && l.incline + '% incline'].filter(Boolean);
        at.insertAdjacentHTML('beforebegin', `<div class="lasttime"><span>Last run · ${esc(fmtDate(lr.date))}: <strong>${esc(bits.join(' · '))}</strong></span><button type="button" class="btn ghost" data-use-last-run>Use these</button></div>`);
      }
      return;
    }
    // last time
    const last = lastSession(card.dataset.name, logDateValue());
    const anchor = card.querySelector('.exercise-collapsible > .setline:not(.setrow)') || card.querySelector('.setrows');
    if (anchor && last) {
      anchor.insertAdjacentHTML('beforebegin',
        `<div class="lasttime"><span>Last time · ${esc(fmtDate(last.date))}: <strong>${esc(last.sets.map(fmtSet).join(' · '))}</strong></span><button type="button" class="btn ghost" data-use-last>Use these</button></div>`);
      const adv = rpeAdvice(last, (activeWorkout.items || []).find(it => it.name === card.dataset.name));
      if (adv) anchor.insertAdjacentHTML('beforebegin',
        `<div class="rpehint ${adv.kind}"><span>${esc(adv.text)}</span><button type="button" class="btn ghost" data-use-weight="${adv.weight}">Use ${adv.weight} kg</button></div>`);
    }
    // plates
    const add = card.querySelector('[data-addset]');
    if (add && card.querySelector('.setrow [data-field=weight]')) {
      add.insertAdjacentHTML('afterend', '<button type="button" class="btn ghost plates-btn" data-warm>🔥 Warm-up</button><button type="button" class="btn ghost plates-btn" data-plates>⚖ Plates</button><div class="platepanel hidden" data-warm-panel></div><div class="platepanel hidden" data-plate-panel></div>');
    }
  }
  function enhanceWorkoutModal() {
    const list = $('workoutExercises');
    if (!list) return;
    list.querySelectorAll('.exercise').forEach(card => {
      const orig = card.dataset.name;
      const to = state.swaps && state.swaps[swapKey(activeWorkout.program, logWeek(), activeWorkout.day, orig)];
      if (to && norm(to) !== norm(orig)) doSwap(card, to, 'stored');
    });
    restoreLoggedValues(list);
    list.querySelectorAll('.exercise').forEach(prefillCard);
    list.querySelectorAll('.exercise').forEach(enhanceCard);
    prefillNote(list);
    startSessionUI(list);
    $('logDate')?.addEventListener('change', () => onLogDateChange(list));
    addExerciseBox(list);
    list.addEventListener('input', e => {
      if (e.target.closest && (e.target.closest('.setrow') || e.target.matches('[data-runfield]'))) list.dataset.dirty = '1';
      const c = e.target.closest('.exercise');
      refreshPlatePanel(c); refreshWarmPanel(c);
      if (e.target.matches && e.target.matches('[data-exnote]')) { const pv = c.querySelector('.exnote-preview'); if (pv) pv.textContent = e.target.value.trim() ? ': ' + e.target.value.trim().slice(0, 48) : ''; }
    });
    list.addEventListener('change', e => { if (e.target.matches && e.target.matches('[data-exnote]')) saveNote(e.target.closest('.exercise')); });
    list.addEventListener('click', e => {
      const card = e.target.closest('.exercise');
      if (!card) return;
      if (e.target.closest('[data-setcheck]')) list.dataset.dirty = '1';
      if (e.target.closest('[data-use-last-run]')) {
        const lr = lastRun(card.dataset.name, logDateValue());
        if (lr) { ['duration', 'distance', 'speed', 'incline'].forEach(k => { const i = card.querySelector(`[data-runfield="${k}"]`); if (i && num(lr.log[k]) > 0) { i.value = lr.log[k]; i.dispatchEvent(new Event('input', { bubbles: true })); } }); toast('Filled from ' + fmtDate(lr.date)); }
        return;
      }
      if (e.target.closest('[data-use-last]')) { useLastValues(card); return; }
      if (e.target.closest('[data-plates]')) {
        const p = card.querySelector('[data-plate-panel]');
        p.classList.toggle('hidden');
        refreshPlatePanel(card);
        return;
      }
      if (e.target.closest('[data-warm]')) { card.querySelector('[data-warm-panel]').classList.toggle('hidden'); refreshWarmPanel(card); return; }
      const uw = e.target.closest('[data-use-weight]');
      if (uw) { setWeights(card, num(uw.dataset.useWeight)); return; }
      if (e.target.closest('[data-addset]')) setTimeout(() => { refreshPlatePanel(card); refreshWarmPanel(card); }, 0);
      if (e.target.closest('[data-swap]')) { toggleSwapPanel(card); return; }
      const go = e.target.closest('[data-swap-go]');
      if (go) {
        if (go.dataset.swapGo === 'cancel') { card.querySelector('[data-swap-panel]').classList.add('hidden'); return; }
        doSwap(card, card.querySelector('[data-swap-name]')?.value, go.dataset.swapGo);
      }
    });
    syncWake();
  }
  // start the rest pill when a set is ticked
  document.addEventListener('click', e => {
    const b = e.target.closest && e.target.closest('#workoutExercises [data-setcheck]');
    if (!b) return;
    setTimeout(() => {
      if (!b.classList.contains('checked')) return;
      noteTick();
      prepAudio();
      const card = b.closest('.exercise');
      let rests = [];
      try { rests = JSON.parse(card.dataset.restTimes || '[]'); } catch (_) { /* ignore */ }
      const n = card.querySelectorAll('[data-setcheck].checked').length;
      const secs = rests.length ? num(rests[Math.min(Math.max(n - 1, 0), rests.length - 1)]) : cfg().defaultRest;
      if (secs > 0) startRest(secs, card.dataset.name);
    }, 0);
  });

  /* ───────────── 6. personal records ───────────── */
  const epley = (w, r) => (w > 0 && r > 0 && r <= 12) ? (r === 1 ? w : w * (1 + r / 30)) : 0;
  function prTable(logs) {
    const t = {};
    for (const l of logs || []) {
      const w = num(l.weight), r = Math.round(num(l.reps));
      if (!(w > 0) || !(r > 0) || !l.exercise) continue;
      const k = norm(l.exercise);
      const e = t[k] || (t[k] = { name: String(l.exercise).trim(), bestW: null, bestE: null, byReps: {} });
      if (!e.bestW || w > e.bestW.w || (w === e.bestW.w && r > e.bestW.r)) e.bestW = { w, r, date: l.date };
      const ev = epley(w, r);
      if (ev > 0 && (!e.bestE || ev > e.bestE.v)) e.bestE = { v: ev, w, r, date: l.date };
      if (!e.byReps[r] || w > e.byReps[r].w) e.byReps[r] = { w, date: l.date };
    }
    return t;
  }
  function detectPRs(before, added, afterTable) {
    const after = afterTable || prTable(state.logs);
    const out = [];
    const seen = new Set(added.map(l => norm(l.exercise)).filter(Boolean));
    seen.forEach(k => {
      const b = before[k], a = after[k];
      if (!b || !a) return; // first time logging an exercise is a baseline, not a PR
      if (a.bestW.w > b.bestW.w) out.push(`${a.name} ${a.bestW.w} kg × ${a.bestW.r}`);
      else if (a.bestE && b.bestE && a.bestE.v > b.bestE.v + 0.05) out.push(`${a.name} est. 1RM ${r1(a.bestE.v)} kg`);
      else {
        const reps = added.filter(l => norm(l.exercise) === k).map(l => Math.round(num(l.reps))).filter(r => r > 0);
        const hit = reps.find(r => b.byReps[r] && a.byReps[r] && a.byReps[r].w > b.byReps[r].w);
        if (hit) out.push(`${a.name} ${a.byReps[hit].w} kg × ${hit}`);
      }
    });
    return out;
  }
  function renderRecords() {
    const el = $('recordsList');
    if (!el) return;
    const rows = Object.values(prTable(state.logs)).sort((a, b) => b.bestW.w - a.bestW.w);
    if (!rows.length) { el.innerHTML = '<div class="empty">Your logged bests will appear here.</div>'; return; }
    el.innerHTML = rows.map(e => {
      const reps = Object.keys(e.byReps).map(Number).sort((a, b) => a - b).slice(0, 12);
      return `<details class="record"><summary><span>${esc(e.name)}</span><strong>${r2(e.bestW.w)} kg</strong></summary><div class="record-body">` +
        `<div class="muted small">Heaviest: <strong>${r2(e.bestW.w)} kg × ${e.bestW.r}</strong> · ${esc(fmtDate(e.bestW.date))}</div>` +
        (e.bestE ? `<div class="muted small">Est. 1RM (Epley): <strong>${r1(e.bestE.v)} kg</strong> from ${r2(e.bestE.w)} × ${e.bestE.r} · ${esc(fmtDate(e.bestE.date))}</div>` : '') +
        `<div class="repbests">${reps.map(r => `<span class="pill">${r} rep${r > 1 ? 's' : ''}: <strong>${r2(e.byReps[r].w)}</strong></span>`).join('')}</div>` +
        `<button type="button" class="btn ghost" style="margin-top:10px" data-ex-detail="${esc(e.name)}">📈 Charts &amp; history</button></div></details>`;
    }).join('');
    el.querySelectorAll('[data-ex-detail]').forEach(b => b.onclick = () => openExerciseDetail(b.dataset.exDetail));
  }

  /* ───────────── 7. calendar heatmap + streaks ───────────── */
  function renderHeatmap() {
    const el = $('consistency');
    if (!el) return;
    const days = new Map();
    for (const l of state.logs || []) { if (l.date) days.set(l.date, (days.get(l.date) || 0) + (num(l.sets) || 1)); }
    const today = noon(), thisMon = mondayOf(today), COLS = 16, start = addDays(thisMon, -7 * (COLS - 1));
    let cells = '';
    for (let c = 0; c < COLS; c++) for (let r = 0; r < 7; r++) {
      const d = addDays(start, c * 7 + r), key = ymd(d), n = days.get(key) || 0;
      const lvl = d > today ? 'f' : n === 0 ? 0 : n <= 6 ? 1 : n <= 14 ? 2 : n <= 24 ? 3 : 4;
      cells += `<i class="heat l${lvl}" title="${esc(fmtDate(key))}${n ? ' · ' + n + ' set' + (n > 1 ? 's' : '') : ''}"></i>`;
    }
    const weekSet = new Set();
    days.forEach((_, k) => weekSet.add(ymd(mondayOf(parseYmd(k)))));
    let cur = 0, w = thisMon;
    if (!weekSet.has(ymd(w))) w = addDays(w, -7); // a quiet Monday should not zero the streak
    while (weekSet.has(ymd(w))) { cur++; w = addDays(w, -7); }
    let best = 0, run = 0, prev = null;
    [...weekSet].sort().forEach(k => {
      const d = parseYmd(k);
      run = prev && Math.round((d - prev) / 864e5) === 7 ? run + 1 : 1;
      best = Math.max(best, run); prev = d;
    });
    const keys = [...days.keys()];
    const thisWeek = keys.filter(k => k >= ymd(thisMon) && k <= ymd(today)).length;
    const last30 = keys.filter(k => k > ymd(addDays(today, -30)) && k <= ymd(today)).length;
    el.insertAdjacentHTML('afterbegin',
      `<div class="streaks"><div><strong>${cur}</strong><small>week streak</small></div><div><strong>${best}</strong><small>best streak</small></div><div><strong>${thisWeek}</strong><small>this week</small></div><div><strong>${last30}</strong><small>last 30 days</small></div></div>` +
      `<div class="heatmap" role="img" aria-label="Training calendar, last ${COLS} weeks">${cells}</div>` +
      '<div class="heatlegend">Less <i class="heat l0"></i><i class="heat l1"></i><i class="heat l2"></i><i class="heat l3"></i><i class="heat l4"></i> More</div>');
  }

  /* ───────────── 8. muscle volume ───────────── */
  const GROUPS = ['Quads', 'Hams & glutes', 'Chest', 'Back', 'Shoulders', 'Arms', 'Core', 'Olympic', 'Conditioning', 'Other'];
  const MUSCLE_RULES = [
    [/treadmill|\baerobic\b|\brun(ning)?\b|\bbike\b|\bcycle\b|\berg\b|rowing|\browers?\b|recovery walk|mobility|shuttle|jump rope|skipping|assault|swim|\bwalk\b/i, 'Conditioning'],
    [/snatch|clean|jerk|thruster|muscle.?up|swing/i, 'Olympic'],
    [/rear delt|lateral raise|overhead press|military|shoulder|face pull|arnold|upright row|\bohp\b|push press/i, 'Shoulders'],
    [/deadlift|romanian|\brdl\b|hip thrust|glute|hamstring|leg curl|abduction|adduction|good ?morning|bridge|hyperextension|back extension/i, 'Hams & glutes'],
    [/squat|leg press|lunge|leg extension|step.?up|sissy|hack/i, 'Quads'],
    [/row|pull.?up|chin.?up|pulldown|vertical pull|\blat\b|shrug|pullover/i, 'Back'],
    [/bench|chest|\bfly\b|flye|push.?up|dip|\bpec\b|press/i, 'Chest'],
    [/curl|tricep|bicep|skull|hammer|pushdown|forearm/i, 'Arms'],
    [/plank|crunch|sit.?up|\bcore\b|ab wheel|leg raise|hanging|pallof|\bab\b|v-up|russian twist/i, 'Core']
  ];
  function muscleOf(name) {
    const o = state.muscles && state.muscles[name];
    if (o && GROUPS.includes(o)) return o;
    for (const [re, g] of MUSCLE_RULES) if (re.test(name || '')) return g;
    return 'Other';
  }
  function weekOptions() {
    const m = mondayOf(noon());
    return Array.from({ length: 8 }, (_, i) => {
      const d = addDays(m, -7 * i);
      return { key: ymd(d), label: i === 0 ? 'This week' : i === 1 ? 'Last week' : 'Week of ' + d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) };
    });
  }
  function muscleTotals(mondayKey) {
    const end = ymd(addDays(parseYmd(mondayKey), 6)), out = {};
    for (const l of state.logs || []) {
      if (!l.date || l.date < mondayKey || l.date > end || !l.exercise) continue;
      const o = out[muscleOf(l.exercise)] || (out[muscleOf(l.exercise)] = { sets: 0, tonnes: 0 });
      const sets = num(l.sets) || 1;
      o.sets += sets;
      o.tonnes += num(l.weight) * Math.max(0, num(l.reps)) * sets / 1000;
    }
    return out;
  }
  function renderMuscleVolume() {
    const sel = $('mvWeek'), box = $('muscleVolume'), metric = $('mvMetric')?.value || 'sets';
    if (!sel || !box) return;
    const opts = weekOptions();
    if (!sel.options.length) sel.innerHTML = opts.map(o => `<option value="${o.key}">${esc(o.label)}</option>`).join('');
    const cur = sel.value || opts[0].key;
    const prevKey = ymd(addDays(parseYmd(cur), -7));
    const a = muscleTotals(cur), b = muscleTotals(prevKey);
    const rows = Object.keys(a).map(g => ({ g, v: a[g][metric] || 0, p: (b[g] && b[g][metric]) || 0 })).filter(x => x.v > 0).sort((x, y) => y.v - x.v);
    if (!rows.length) { box.innerHTML = '<div class="empty">No logged sets for that week.</div>'; return; }
    const max = Math.max(...rows.map(x => x.v)), unit = metric === 'sets' ? '' : ' t';
    box.innerHTML = rows.map(x => {
      const d = r1(x.v - x.p);
      return `<div class="mvrow"><span class="mvname">${esc(x.g)}</span><div class="mvbar"><i style="width:${Math.max(3, Math.round(100 * x.v / max))}%"></i></div><strong>${r1(x.v)}${unit}</strong><small class="mvdelta ${d > 0 ? 'up' : d < 0 ? 'down' : ''}">${d > 0 ? '+' : ''}${d || '–'}</small></div>`;
    }).join('') + '<div class="muted small" style="margin-top:6px">Change is versus the previous week.</div>';
  }
  function openMuscleEditor(name) {
    modal('Muscle group · ' + name,
      `<div class="field"><label>Counts towards</label><select id="muscleSel">${GROUPS.map(g => `<option ${g === muscleOf(name) ? 'selected' : ''}>${g}</option>`).join('')}</select></div><div class="muted small">Automatic guess: ${esc(MUSCLE_RULES.reduce((f, [re, g]) => f || (re.test(name) ? g : ''), '') || 'Other')}</div>`,
      [{ label: 'Cancel', cls: 'btn ghost', action: closeModal },
       { label: 'Reset to automatic', cls: 'btn ghost', action: () => { if (state.muscles) delete state.muscles[name]; save(); closeModal(); renderProgram(); } },
       { label: 'Save', cls: 'btn primary', action: () => { state.muscles = state.muscles || {}; state.muscles[name] = $('muscleSel').value; save(); closeModal(); renderProgram(); toast(name + ' → ' + state.muscles[name]); } }]);
  }

  /* ───────────── 9. bodyweight log ───────────── */
  const bodyLog = () => (state.bodyLog = Array.isArray(state.bodyLog) ? state.bodyLog : []);
  function syncProfileWeight() {
    const l = [...bodyLog()].sort((a, b) => a.date.localeCompare(b.date)).pop();
    state.profile = state.profile || {};
    if (l) state.profile.bodyweight = String(l.kg);
  }
  function addBodyEntry(date, kg) {
    kg = r1(num(kg));
    if (!date || !(kg > 0)) { toast('Enter a date and a weight'); return false; }
    const log = bodyLog(), i = log.findIndex(x => x.date === date);
    if (i >= 0) log[i] = { date, kg }; else log.push({ date, kg });
    log.sort((a, b) => a.date.localeCompare(b.date));
    syncProfileWeight(); save();
    return true;
  }
  function renderBodyLog() {
    const list = $('bwList'), chart = $('bwChart'), sum = $('bwSummary');
    if (!list || !chart || !sum) return;
    if (!$('bwDate').value) $('bwDate').value = localISODate();
    const log = [...bodyLog()].sort((a, b) => a.date.localeCompare(b.date));
    if (!log.length) {
      sum.textContent = 'No entries yet.'; chart.innerHTML = '<div class="empty">Add your weight to see a trend.</div>'; list.innerHTML = ''; return;
    }
    const latest = log[log.length - 1];
    const ref = [...log].reverse().find(x => x.date <= ymd(addDays(parseYmd(latest.date), -28)));
    sum.textContent = `Latest ${latest.kg} kg (${fmtDate(latest.date)})` + (ref ? ` · ${latest.kg - ref.kg >= 0 ? '+' : '−'}${r1(Math.abs(latest.kg - ref.kg))} kg vs 4 weeks earlier` : '');
    const W = 330, H = 170, L = 34, R = 8, T = 12, B = 26, iw = W - L - R, ih = H - T - B;
    const vals = log.map(x => x.kg), lo = Math.floor(Math.min(...vals) - 1), hi = Math.ceil(Math.max(...vals) + 1);
    const t0 = parseYmd(log[0].date).getTime(), t1 = parseYmd(log[log.length - 1].date).getTime();
    const pts = log.map((p, i) => ({ ...p, x: L + (log.length === 1 || t1 === t0 ? iw / 2 : (parseYmd(p.date).getTime() - t0) / (t1 - t0) * iw), y: T + (hi - p.kg) / ((hi - lo) || 1) * ih }));
    let grid = '';
    for (let i = 0; i < 4; i++) { const v = lo + (hi - lo) * i / 3, y = T + ih - i / 3 * ih; grid += `<line x1="${L}" y1="${y}" x2="${W - R}" y2="${y}" stroke="#293953"/><text x="${L - 6}" y="${y + 3}" fill="#9aabc5" font-size="9" text-anchor="end">${r1(v)}</text>`; }
    chart.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Bodyweight trend">${grid}<polyline points="${pts.map(p => p.x + ',' + p.y).join(' ')}" fill="none" stroke="#8ce0b2" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>${pts.map(p => `<circle cx="${p.x}" cy="${p.y}" r="3.5" fill="#8ce0b2"><title>${p.date}: ${p.kg} kg</title></circle>`).join('')}${pts.filter((p, i) => i === 0 || i === pts.length - 1).map(p => `<text x="${p.x}" y="${H - 8}" fill="#9aabc5" font-size="9" text-anchor="middle">${esc(p.date.slice(5))}</text>`).join('')}</svg>`;
    list.innerHTML = [...log].reverse().slice(0, 8).map(x => `<div class="switchrow"><span>${esc(fmtDate(x.date))}</span><strong>${x.kg} kg</strong><button type="button" class="btn ghost danger" data-bw-del="${x.date}" aria-label="Delete entry">✕</button></div>`).join('');
    list.querySelectorAll('[data-bw-del]').forEach(b => b.onclick = () => {
      const entry = bodyLog().find(x => x.date === b.dataset.bwDel);
      state.bodyLog = bodyLog().filter(x => x.date !== b.dataset.bwDel);
      syncProfileWeight(); save(); renderBodyLog();
      toastAction('Entry removed', 'Undo', () => { if (entry) { addBodyEntry(entry.date, entry.kg); renderBodyLog(); } });
    });
  }

  /* ───────────── 10. deload copy ───────────── */
  function scaleItemForDeload(it, volPct, loadPct) {
    const c = structuredClone(it), f = loadPct / 100;
    const sets = Math.max(1, Math.round((Number(c.sets) || 1) * volPct / 100));
    c.sets = sets;
    if (num(c.loadKg) > 0) c.loadKg = roundWeight(c.loadKg * f);
    if (num(c.pct) > 0) c.pct = r1(c.pct * f);
    if (Array.isArray(c.setScheme) && c.setScheme.length) {
      c.setScheme = c.setScheme.slice(0, sets).map(x => ({ ...x, loadKg: num(x.loadKg) > 0 ? roundWeight(x.loadKg * f) : x.loadKg }));
    }
    c.planNote = [c.planNote, 'Deload'].filter(Boolean).join(' · ');
    return c;
  }
  function createDeloadWeek(w, volPct, loadPct, name) {
    const p = active(), next = programWeekCount(p) + 1, hadCount = p.weekCount, hadNames = { ...(p.weekNames || {}) }, prevWeek = activeWeek();
    const plan = {};
    PLAN_DAYS.forEach(d => {
      const src = dayPlanForWeek(d, w, p) || { type: '', description: '', items: [] };
      plan[d] = { ...structuredClone(src), items: (src.items || []).map(it => scaleItemForDeload(it, volPct, loadPct)) };
    });
    p.weekPlans = p.weekPlans || {};
    p.weekPlans[String(next)] = plan;
    p.weekCount = next; p.week = next; state.week = next;
    p.weekNames = p.weekNames || {};
    p.weekNames[String(next)] = name || ('Deload — ' + weekLabel(w, p));
    save(); render();
    toastAction(weekLabel(next, p) + ' created (' + volPct + '% sets, ' + loadPct + '% load)', 'Undo', () => {
      const q = active();
      delete q.weekPlans[String(next)];
      if (hadCount === undefined) delete q.weekCount; else q.weekCount = hadCount;
      q.weekNames = hadNames; q.week = prevWeek; state.week = prevWeek;
      save(); render();
    });
  }
  function openDeload() {
    const w = activeWeek();
    modal('Deload copy of ' + weekLabel(w),
      '<div class="notice">Creates a new week at the end of the program from the week you are viewing, with fewer sets and slightly lighter loads. Your original week is not changed.</div>' +
      '<div class="formgrid"><div class="field"><label>Sets (% of normal)</label><input id="dlVol" type="number" min="10" max="100" step="5" value="60"></div>' +
      '<div class="field"><label>Load (% of normal)</label><input id="dlLoad" type="number" min="40" max="100" step="5" value="90"></div></div>' +
      `<div class="field"><label>Week name</label><input id="dlName" maxlength="40" value="${esc('Deload — ' + weekLabel(w))}"></div>`,
      [{ label: 'Cancel', cls: 'btn ghost', action: closeModal },
       { label: 'Create deload week', cls: 'btn primary', action: () => {
         const v = Math.max(10, Math.min(100, num($('dlVol').value) || 60)), l = Math.max(40, Math.min(100, num($('dlLoad').value) || 90));
         const name = $('dlName').value.trim();
         closeModal(); createDeloadWeek(w, v, l, name);
       } }]);
  }

  /* ───────────── settings (tools card) ───────────── */
  function renderToolSettings() {
    if (!$('toolBarKg')) return;
    const c = cfg();
    $('toolBarKg').value = c.barKg;
    $('toolDefaultRest').value = c.defaultRest;
    $('toolPlates').value = c.plates.join(', ');
    $('toolKeepAwake').checked = !!c.keepAwake;
    $('toolSound').checked = !!c.sound;
    if ($('toolPrefill')) $('toolPrefill').checked = !!c.prefillLast;
    updatePlateTool();
    updateBackupUI(); updateInstallUI();
  }
  function updatePlateTool() {
    const out = $('plateOut'), t = num($('plateTarget')?.value);
    if (!out) return;
    out.innerHTML = t > 0 ? plateLine(t) : 'Enter a weight to see the plates per side.';
  }
  function bindToolSettings() {
    const save_ = $('saveTools');
    if (!save_ || save_.dataset.bound) return;
    save_.dataset.bound = '1';
    save_.onclick = () => {
      const plates = [...new Set(String($('toolPlates').value).split(/[,\s]+/).map(Number).filter(x => x > 0))].sort((a, b) => b - a);
      if (!plates.length) { toast('Enter at least one plate size'); return; }
      state.settings = { ...(state.settings || {}), barKg: Math.max(0, num($('toolBarKg').value)), plates, defaultRest: Math.max(0, Math.round(num($('toolDefaultRest').value))), keepAwake: $('toolKeepAwake').checked, sound: $('toolSound').checked, prefillLast: $('toolPrefill') ? $('toolPrefill').checked : true };
      save(); renderToolSettings(); toast('Tool settings saved');
    };
    $('plateTarget').addEventListener('input', updatePlateTool);
    $('bwAdd')?.addEventListener('click', () => { if (addBodyEntry($('bwDate').value, $('bwKg').value)) { $('bwKg').value = ''; renderBodyLog(); toast('Bodyweight saved'); } });
    $('mvWeek')?.addEventListener('change', renderMuscleVolume);
    $('wrWeek')?.addEventListener('change', renderWeeklyReview);
    $('nudgeBackup')?.addEventListener('click', () => exportJSON());
    $('nudgeLater')?.addEventListener('click', () => { setCfg({ nudgeUntil: Date.now() + 7 * DAY_MS }); updateBackupUI(); });
    $('exportNow')?.addEventListener('click', () => exportJSON());
    $('installApp')?.addEventListener('click', async () => { if (!deferredInstall) return; deferredInstall.prompt(); try { await deferredInstall.userChoice; } catch (e) { /* ignored */ } deferredInstall = null; updateInstallUI(); });
    $('mvMetric')?.addEventListener('change', renderMuscleVolume);
  }


  /* ───────────── setCfg ───────────── */
  const setCfg = patch => { state.settings = { ...(state.settings || {}), ...patch }; save(); };

  /* ───────────── 1 (batch 2). warm-up sets ───────────── */
  function loadable(x) {
    const c = cfg(), ps = c.plates.filter(p => p > 0);
    if (!ps.length) return r2(x);
    const step = 2 * Math.min(...ps);
    return Math.max(c.barKg, r2(c.barKg + Math.round((x - c.barKg) / step) * step));
  }
  function warmupSets(work, reps) {
    const c = cfg();
    if (!(work > c.barKg + 1e-9)) return [];
    const raw = [[c.barKg, 8], [loadable(work * 0.5), 5], [loadable(work * 0.7), 3], [loadable(work * 0.85), 2]];
    if (reps > 0 && reps <= 5 && work >= 100) raw.push([loadable(work * 0.92), 1]);
    const out = [];
    raw.forEach(([w, r]) => { if (w < work - 1e-9 && (!out.length || w > out[out.length - 1][0] + 1e-9)) out.push([w, r]); });
    return out;
  }
  function refreshWarmPanel(card) {
    const panel = card?.querySelector('[data-warm-panel]');
    if (!panel || panel.classList.contains('hidden')) return;
    const rows = [...card.querySelectorAll('.setrow')];
    const wOf = r => num(r.querySelector('[data-field=weight]')?.value);
    const ws = rows.map(wOf).filter(w => w > 0);
    if (!ws.length) { panel.innerHTML = '<div class="muted small">Enter a working weight first.</div>'; return; }
    const work = Math.max(...ws), c = cfg();
    const reps = num(rows.find(r => wOf(r) === work)?.querySelector('[data-field=reps]')?.value);
    const sets = warmupSets(work, reps);
    panel.innerHTML = !sets.length
      ? `<div class="muted small">${r2(work)} kg is at or below the ${c.barKg} kg bar — no warm-up needed.</div>`
      : `<div class="muted small">Working set: <strong>${r2(work)} kg${reps ? ' × ' + reps : ''}</strong></div>` +
        sets.map(([w, r]) => { const b = plateBreakdown(w, c.barKg, c.plates); return `<div class="plateline"><strong>${r2(w)} kg × ${r}</strong> <span class="muted">${b && !b.below ? (b.used.length ? fmtPlates(b.used) + ' per side' : 'bar only') : ''}</span></div>`; }).join('') +
        '<div class="muted small" style="margin-top:4px">Reference only — warm-up sets are not logged.</div>';
  }

  /* ───────────── 2 (batch 2). add an exercise to today's session ───────────── */
  function addExerciseBox(list) {
    if ($('addExBox')) return;
    ensureLibraryDatalist();
    list.insertAdjacentHTML('afterend',
      '<div id="addExBox" class="addex"><button type="button" class="btn full" data-addex-open>＋ Add an exercise to this session</button>' +
      '<div class="addex-form hidden"><div class="field"><label>Exercise</label><input type="text" data-addex-name list="thqLibrary" placeholder="Type or pick an exercise" autocomplete="off"></div>' +
      '<div class="formgrid"><div class="field"><label>Sets</label><input type="number" data-addex-sets min="1" max="12" value="3" inputmode="numeric"></div><div class="field"><label>Reps</label><input data-addex-reps value="10"></div></div>' +
      '<label class="switchrow"><span>Also add it to this week\'s plan</span><input type="checkbox" data-addex-plan></label>' +
      '<div class="btnrow"><button type="button" class="btn primary" data-addex-go>Add</button><button type="button" class="btn ghost" data-addex-cancel>Cancel</button></div></div></div>');
    const box = $('addExBox'), form = box.querySelector('.addex-form');
    box.addEventListener('click', e => {
      if (e.target.closest('[data-addex-open]')) { form.classList.toggle('hidden'); box.querySelector('[data-addex-name]').focus(); return; }
      if (e.target.closest('[data-addex-cancel]')) { form.classList.add('hidden'); return; }
      if (!e.target.closest('[data-addex-go]')) return;
      const name = box.querySelector('[data-addex-name]').value.trim();
      if (!name) { toast('Choose or type an exercise'); return; }
      if (activeWorkout.items.some(it => norm(it.name) === norm(name))) { toast(name + ' is already in this session'); return; }
      const sets = Math.max(1, Math.min(12, Math.round(num(box.querySelector('[data-addex-sets]').value) || 3)));
      const item = { name, role: 'accessory', sets, reps: box.querySelector('[data-addex-reps]').value.trim() || '10', unitType: 'reps', loadKg: 0, loadIncrementKg: 0, pct: 0, restTimes: '', durationSeconds: 0, progressiveRamp: false, setScheme: [], supersetGroup: '' };
      if (box.querySelector('[data-addex-plan]').checked) { const plan = mutableDayPlan(activeWorkout.day, logWeek()); plan.items = plan.items || []; plan.items.push({ ...item }); }
      if (!(state.exerciseLibrary || []).some(x => norm(x) === norm(name))) state.exerciseLibrary.push(name);
      save();
      activeWorkout.items.push(item);
      const tpl = document.createElement('template');
      tpl.innerHTML = workoutItemHTML(item, activeWorkout.items.length - 1).trim();
      const nc = tpl.content.firstElementChild;
      list.appendChild(nc);
      bindWorkoutCard(nc); enhanceCard(nc);
      form.classList.add('hidden');
      box.querySelector('[data-addex-name]').value = '';
      nc.scrollIntoView({ block: 'center', behavior: 'smooth' });
      toast(name + ' added to this session');
    });
  }

  /* ───────────── 3 (batch 2). persistent exercise notes ───────────── */
  function saveNote(card) {
    const ta = card?.querySelector('[data-exnote]');
    if (!ta) return;
    const key = norm(card.dataset.name), text = ta.value.trim();
    state.exerciseNotes = state.exerciseNotes || {};
    if (text) state.exerciseNotes[key] = { text, date: localISODate() }; else delete state.exerciseNotes[key];
    save();
  }

  /* ───────────── 4 (batch 2). load suggestion from last session's RPE ───────────── */
  function rpeAdvice(last, item) {
    const sets = last.sets.filter(l => num(l.rpe) > 0 && num(l.weight) > 0);
    if (!sets.length) return null;
    const top = Math.max(...sets.map(l => num(l.weight)));
    const worst = Math.max(...sets.map(l => num(l.rpe)));
    const avg = sets.reduce((a, l) => a + num(l.rpe), 0) / sets.length;
    const inc = num(item && item.loadIncrementKg) || num(state.rounding) || 2.5;
    if (worst >= 9.5) return { kind: 'hold', weight: r2(top), text: `Last time hit RPE ${r1(worst)} — hold ${r2(top)} kg.` };
    if (avg <= 7.5 && worst <= 8) return { kind: 'up', weight: r2(top + inc), text: `Last time averaged RPE ${r1(avg)} — try ${r2(top + inc)} kg (+${r2(inc)}).` };
    return { kind: 'same', weight: r2(top), text: `Last time RPE ${r1(avg)} — repeat ${r2(top)} kg and aim for one more rep.` };
  }
  function setWeights(card, w) {
    card.querySelectorAll('.setrow [data-field=weight]').forEach(i => { i.value = w; i.dispatchEvent(new Event('input', { bubbles: true })); });
    toast('Set weights to ' + w + ' kg');
  }

  /* ───────────── 5 (batch 2). whole-session timer ───────────── */
  const session = { start: 0, ticks: [], iv: 0 };
  const clock = s => { s = Math.max(0, Math.round(s)); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60); return (h ? h + ':' + pad(m) : m) + ':' + pad(s % 60); };
  function avgGap() {
    const g = [];
    for (let i = 1; i < session.ticks.length; i++) { const d = (session.ticks[i] - session.ticks[i - 1]) / 1000; if (d > 0 && d < 600) g.push(d); }
    return g.length ? g.reduce((a, b) => a + b, 0) / g.length : 0;
  }
  function renderSession() {
    const tm = $('sessTime'), mt = $('sessMeta');
    if (!tm) return;
    if (!session.start) { tm.textContent = '0:00'; mt.textContent = 'starts at your first set'; return; }
    tm.textContent = clock((Date.now() - session.start) / 1000);
    const n = session.ticks.length, g = avgGap();
    mt.textContent = n + ' set' + (n > 1 ? 's' : '') + ' done' + (g ? ' · avg ' + clock(g) + ' between sets' : '');
  }
  function noteTick() { const now = Date.now(); if (!session.start) session.start = now; session.ticks.push(now); renderSession(); }
  function sessionSeconds() { return session.start ? Math.round((Date.now() - session.start) / 1000) : 0; }
  function endSession() { clearInterval(session.iv); session.iv = 0; session.start = 0; session.ticks = []; }
  function startSessionUI(list) {
    endSession();
    $('sessionBar')?.remove();
    list.insertAdjacentHTML('beforebegin', '<div class="sessionbar" id="sessionBar">⏱ <strong id="sessTime">0:00</strong><span class="muted small" id="sessMeta"></span></div>');
    renderSession();
    session.iv = setInterval(renderSession, 1000);
  }

  /* ───────────── 6 (batch 2). offer to raise a max after a strong set ───────────── */
  function maxKeyFor(name) {
    const n = norm(name), keys = Object.keys(state.maxes || {});
    return keys.find(k => norm(k) === n) || (n.includes('front squat') ? 'Front squat' : n.includes('back squat') ? 'Back squat' : n.includes('snatch') ? 'Snatch' : n.includes('clean') ? 'Clean & jerk' : null);
  }
  function maxProposals(added) {
    const best = {};
    added.forEach(l => {
      const w = num(l.weight), r = Math.round(num(l.reps));
      if (!(w > 0) || r < 1 || r > 8) return;
      const v = epley(w, r), k = norm(l.exercise);
      if (!best[k] || v > best[k].v) best[k] = { v, w, r, name: l.exercise };
    });
    const out = [];
    Object.values(best).forEach(b => {
      const key = maxKeyFor(b.name), cur = key ? num(state.maxes[key]) : 0;
      if (!key || !(cur > 0) || out.some(o => o.key === key)) return;
      const est = roundWeight(b.v);
      if (est >= cur * 1.01) out.push({ key, cur, est, from: `${r2(b.w)} × ${b.r}` });
    });
    return out;
  }
  function offerMaxUpdates(added) {
    const props = maxProposals(added);
    if (!props.length) return;
    modal('Update your max?',
      '<div class="notice">Today\'s sets suggest a higher max. Percentage-based loads are calculated from your maxes, so updating changes future weights.</div>' +
      props.map((p, i) => `<label class="copy-day"><input type="checkbox" data-maxprop="${i}" checked><span>${esc(p.key)}</span><small class="muted">${p.cur} → <strong>${p.est} kg</strong> · from ${esc(p.from)}</small></label>`).join('') +
      '<div class="muted small" style="margin-top:8px">Estimated 1RM (Epley), using sets of 8 reps or fewer.</div>',
      [{ label: 'Not now', cls: 'btn ghost', action: closeModal },
       { label: 'Update selected', cls: 'btn primary', action: () => {
         const picked = [...document.querySelectorAll('[data-maxprop]:checked')].map(i => props[Number(i.dataset.maxprop)]);
         picked.forEach(p => { state.maxes[p.key] = p.est; });
         closeModal();
         if (picked.length) { save(); render(); toast('Max updated: ' + picked.map(p => p.key + ' ' + p.est + ' kg').join(', ')); }
       } }]);
  }

  /* ───────────── 7 (batch 2). weekly review ───────────── */
  const hasSession = p => !!p && ((p.items || []).length > 0 || !!p.type);
  function renderWeeklyReview() {
    const sel = $('wrWeek'), box = $('weeklyReview');
    if (!sel || !box) return;
    const opts = weekOptions();
    if (!sel.options.length) sel.innerHTML = opts.map(o => `<option value="${o.key}">${esc(o.label)}</option>`).join('');
    const startKey = sel.value || opts[0].key, endKey = ymd(addDays(parseYmd(startKey), 6)), prevKey = ymd(addDays(parseYmd(startKey), -7)), prevEnd = ymd(addDays(parseYmd(prevKey), 6));
    const isCurrent = startKey === opts[0].key;
    const within = (a, b) => l => l.date && l.date >= a && l.date <= b && l.exercise;
    const wk = (state.logs || []).filter(within(startKey, endKey)), pv = (state.logs || []).filter(within(prevKey, prevEnd));
    if (!wk.length && !isCurrent) { box.innerHTML = '<div class="empty">No sessions logged that week.</div>'; return; }
    const tot = L => ({ sets: L.reduce((a, l) => a + (num(l.sets) || 1), 0), t: L.reduce((a, l) => a + num(l.weight) * Math.max(0, num(l.reps)) * (num(l.sets) || 1) / 1000, 0) });
    const a = tot(wk), b = tot(pv);
    const freq = {}; wk.forEach(l => { freq[l.week] = (freq[l.week] || 0) + 1; });
    const progWeek = Number(Object.keys(freq).sort((x, y) => freq[y] - freq[x])[0]) || activeWeek();
    const planned = PLAN_DAYS.filter(d => (dayPlanForWeek(d, progWeek)?.items || []).length);
    const logged = new Set(wk.map(l => l.day)), dates = new Set(wk.map(l => l.date));
    const todayIdx = (new Date().getDay() + 6) % 7;
    const missed = planned.filter(d => !logged.has(d) && (!isCurrent || PLAN_DAYS.indexOf(d) < todayIdx));
    const before = prTable((state.logs || []).filter(l => l.date && l.date < startKey));
    const prs = wk.length ? detectPRs(before, wk, prTable((state.logs || []).filter(l => l.date && l.date <= endKey))) : [];
    const secs = [...new Map(wk.filter(l => num(l.sessionSec) > 0).map(l => [l.date, l.sessionSec])).values()];
    const avgMin = secs.length ? Math.round(secs.reduce((x, y) => x + y, 0) / secs.length / 60) : 0;
    const dl = (v, unit = '') => v ? `<em class="${v > 0 ? 'up' : 'down'}">${v > 0 ? '+' : '−'}${Math.abs(v)}${unit}</em>` : '';
    box.innerHTML =
      `<div class="reviewgrid"><div><strong>${dates.size}<small> / ${planned.length}</small></strong><span>sessions</span></div>` +
      `<div><strong>${a.sets}</strong><span>sets ${dl(a.sets - b.sets)}</span></div>` +
      `<div><strong>${r1(a.t)} t</strong><span>volume ${dl(r1(a.t - b.t), ' t')}</span></div>` +
      `<div><strong>${avgMin ? avgMin + ' min' : '–'}</strong><span>avg session</span></div></div>` +
      (prs.length ? `<h4 class="reviewhead">🏆 Personal records</h4><ul class="reviewlist">${prs.map(x => `<li>${esc(x)}</li>`).join('')}</ul>` : '') +
      (missed.length ? `<h4 class="reviewhead">Planned but not logged</h4><div class="reviewmissed">${missed.map(d => `<span>${esc(d)}${isCurrent ? ` <button type="button" class="btn ghost" data-review-move="${d}">Move…</button>` : ''}</span>`).join('')}</div>` : (planned.length && dates.size >= planned.length ? '<div class="muted small" style="margin-top:8px">Every planned session was logged. 💪</div>' : ''));
    box.querySelectorAll('[data-review-move]').forEach(btn => btn.onclick = () => openMoveDay(btn.dataset.reviewMove));
  }

  /* ───────────── 8 (batch 2). per-exercise detail ───────────── */
  function exerciseSessions(name) {
    const key = norm(name), by = {};
    (state.logs || []).forEach(l => {
      if (norm(l.exercise) !== key || !l.date) return;
      const w = num(l.weight), r = Math.round(num(l.reps));
      if (!(w > 0 && r > 0)) return;
      const s = by[l.date] || (by[l.date] = { date: l.date, sets: [], top: 0, e1: 0, vol: 0 });
      s.sets.push(l); s.top = Math.max(s.top, w); s.e1 = Math.max(s.e1, epley(w, r)); s.vol += w * r / 1000;
    });
    return Object.values(by).sort((x, y) => x.date.localeCompare(y.date));
  }
  function trendSVG(points, label, unit) {
    if (points.length < 2) return `<div class="muted small">Log this exercise on at least two days to see ${esc(label.toLowerCase())}.</div>`;
    const W = 330, H = 150, L = 36, R = 8, T = 10, B = 24, iw = W - L - R, ih = H - T - B;
    const vals = points.map(p => p.v), lo = Math.min(...vals), hi = Math.max(...vals), pad_ = (hi - lo) * 0.15 || 1;
    const y0 = lo - pad_, y1 = hi + pad_;
    const t0 = parseYmd(points[0].date).getTime(), t1 = parseYmd(points[points.length - 1].date).getTime();
    const pts = points.map(p => ({ ...p, x: L + (t1 === t0 ? iw / 2 : (parseYmd(p.date).getTime() - t0) / (t1 - t0) * iw), y: T + (y1 - p.v) / (y1 - y0) * ih }));
    let grid = '';
    for (let i = 0; i < 3; i++) { const v = y0 + (y1 - y0) * i / 2, y = T + ih - i / 2 * ih; grid += `<line x1="${L}" y1="${y}" x2="${W - R}" y2="${y}" stroke="#293953"/><text x="${L - 5}" y="${y + 3}" fill="#9aabc5" font-size="9" text-anchor="end">${r1(v)}</text>`; }
    return `<svg class="trendsvg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(label)}">${grid}<polyline points="${pts.map(p => p.x + ',' + p.y).join(' ')}" fill="none" stroke="#8ce0b2" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>${pts.map(p => `<circle cx="${p.x}" cy="${p.y}" r="3.2" fill="#8ce0b2"><title>${p.date}: ${r1(p.v)} ${unit}</title></circle>`).join('')}<text x="${pts[0].x}" y="${H - 6}" fill="#9aabc5" font-size="9" text-anchor="start">${esc(pts[0].date.slice(5))}</text><text x="${pts[pts.length - 1].x}" y="${H - 6}" fill="#9aabc5" font-size="9" text-anchor="end">${esc(pts[pts.length - 1].date.slice(5))}</text></svg>`;
  }
  function openExerciseDetail(name) {
    const ss = exerciseSessions(name), t = prTable(state.logs)[norm(name)];
    const note = (state.exerciseNotes || {})[norm(name)];
    const body =
      `<div class="reviewgrid"><div><strong>${t ? r2(t.bestW.w) : '–'}</strong><span>heaviest kg</span></div><div><strong>${t && t.bestE ? r1(t.bestE.v) : '–'}</strong><span>est. 1RM</span></div><div><strong>${ss.length}</strong><span>sessions</span></div><div><strong>${ss.reduce((a, s) => a + s.sets.length, 0)}</strong><span>total sets</span></div></div>` +
      `<div class="muted small" style="margin:8px 0">Counts towards <strong>${esc(muscleOf(name))}</strong>${note ? ' · 📝 ' + esc(note.text) : ''}</div>` +
      '<h4 class="reviewhead">Estimated 1RM</h4>' + trendSVG(ss.filter(s => s.e1 > 0).map(s => ({ date: s.date, v: s.e1 })), 'Estimated 1RM', 'kg') +
      '<h4 class="reviewhead">Heaviest set per session</h4>' + trendSVG(ss.map(s => ({ date: s.date, v: s.top })), 'Heaviest set', 'kg') +
      '<h4 class="reviewhead">Volume per session</h4>' + trendSVG(ss.map(s => ({ date: s.date, v: s.vol })), 'Volume', 't') +
      '<h4 class="reviewhead">Recent sessions</h4>' + [...ss].reverse().slice(0, 8).map(s => `<div class="plateline"><strong>${esc(fmtDate(s.date))}</strong> <span class="muted">${esc(s.sets.map(fmtSet).join(' · '))}</span></div>`).join('');
    modal(name, body, [{ label: 'Close', cls: 'btn primary', action: closeModal }]);
  }

  /* ───────────── 9 (batch 2). backup nudge + install ───────────── */
  const DAY_MS = 864e5;
  function lastBackupMs() {
    let t = 0;
    try { if (typeof driveLastBackup === 'string' && driveLastBackup) t = Math.max(t, Date.parse(driveLastBackup) || 0); } catch (e) { /* not defined yet */ }
    try { t = Math.max(t, Number(localStorage.getItem('trainingHQ_lastExport')) || 0); } catch (e) { /* storage unavailable */ }
    return t;
  }
  const syncOn = () => { try { return !!localStorage.getItem('trainingHQ_syncKey'); } catch (e) { return false; } };
  const sessionDays = () => new Set((state.logs || []).map(l => l.date).filter(Boolean)).size;
  function updateBackupUI() {
    const last = lastBackupMs(), age = last ? (Date.now() - last) / DAY_MS : Infinity, sync = syncOn();
    const info = $('backupInfo'), nudge = $('backupNudge');
    if (info) info.textContent = (last ? `Last backup: ${new Date(last).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })} (${Math.floor(age)} day${Math.floor(age) === 1 ? '' : 's'} ago).` : 'You have not exported a backup from this device yet.') + (sync ? ' Cross-device sync is on.' : '');
    if (!nudge) return;
    const need = !sync && sessionDays() >= 3 && age > 14 && !(num(state.settings && state.settings.nudgeUntil) > Date.now());
    nudge.classList.toggle('hidden', !need);
    if (need && $('nudgeText')) $('nudgeText').textContent = last ? `It has been ${Math.floor(age)} days since your last backup.` : `You have logged ${sessionDays()} sessions and have not backed up yet.`;
  }
  let deferredInstall = null;
  const standalone = () => (window.matchMedia && matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true;
  function updateInstallUI() {
    $('installApp')?.classList.toggle('hidden', !deferredInstall || standalone());
    $('iosTip')?.classList.toggle('hidden', !(/iphone|ipad|ipod/i.test(navigator.userAgent) && !standalone()));
  }
  window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); deferredInstall = e; updateInstallUI(); });
  window.addEventListener('appinstalled', () => { deferredInstall = null; updateInstallUI(); toast('Training HQ installed'); });

  /* ───────────── 10 (batch 2). move a session to another day ───────────── */
  function openMoveDay(src) {
    const week = activeWeek(), todayIdx = (new Date().getDay() + 6) % 7, others = PLAN_DAYS.filter(d => d !== src);
    const free = d => !hasSession(dayPlanForWeek(d, week));
    const dflt = others.find(d => PLAN_DAYS.indexOf(d) >= todayIdx && free(d)) || others.find(free) || others[0];
    modal('Move ' + src,
      `<div class="notice">Move ${esc(src)}'s session (${esc(weekLabel(week))}) to another day. If that day already has a session, the two swap places. Only this week changes.</div>` +
      `<div class="copy-days">${others.map(d => { const p = dayPlanForWeek(d, week), n = (p?.items || []).length; return `<label class="copy-day"><input type="radio" name="moveTarget" value="${d}"${d === dflt ? ' checked' : ''}><span>${d}</span><small class="muted">${n ? esc(p.type || 'Session') + ' · ' + n + ' exercise' + (n > 1 ? 's' : '') : 'rest day'}</small></label>`; }).join('')}</div>`,
      [{ label: 'Cancel', cls: 'btn ghost', action: closeModal },
       { label: 'Move', cls: 'btn primary', action: () => { const d = document.querySelector('input[name=moveTarget]:checked')?.value; if (!d) return; closeModal(); moveDay(src, d); } }]);
  }
  function moveDay(src, target) {
    const week = activeWeek(), a = snapshotDay(src, week), b = snapshotDay(target, week), swapped = hasSession(b);
    setDayPlan(target, week, a);
    setDayPlan(src, week, swapped ? b : { type: '', description: '', items: [] });
    save(); renderProgram(); renderWeeklyReview();
    toastAction((swapped ? 'Swapped ' + src + ' and ' + target : 'Moved ' + src + ' → ' + target) + ' (' + weekLabel(week) + ')', 'Undo', () => {
      setDayPlan(src, week, a); setDayPlan(target, week, b); save(); renderProgram(); renderWeeklyReview();
    });
  }


  /* ───────────── saved numbers: restore when a workout is reopened, replace when it is re-saved ───────────── */
  const rowIndexOf = l => { const m = /-(\d{1,2})$/.exec(String(l.id || '')); return m ? Number(m[1]) : -1; }; // saveWorkout ids end in the row number
  function markExerciseState(card) {
    const rows = [...card.querySelectorAll('.setrow')];
    const allDone = rows.length > 0 && rows.every(r => r.querySelector('[data-setcheck]')?.classList.contains('checked'));
    const ex = card.querySelector('[data-exdone]');
    if (ex) ex.checked = allDone;
    card.classList.toggle('exercise-done', allDone);
    card.classList.add('is-expanded'); card.classList.remove('is-collapsed'); // show the numbers instead of hiding them
    const tg = card.querySelector('[data-collapse-ex]');
    if (tg) tg.textContent = 'Minimise';
  }
  function restoreCard(card, logs) {
    if (card.dataset.run === '1') {
      const l = logs[logs.length - 1];
      ['duration', 'distance', 'speed', 'incline'].forEach(k => { const i = card.querySelector(`[data-runfield="${k}"]`); if (i && num(l[k]) > 0) i.value = l[k]; });
      const ex = card.querySelector('[data-exdone]');
      if (ex && l.done) { ex.checked = true; card.classList.add('exercise-done'); }
      card.classList.add('is-expanded'); card.classList.remove('is-collapsed');
      card.dataset.restored = '1';
      return true;
    }
    const byIdx = new Map(), loose = [];
    logs.forEach(l => { const i = rowIndexOf(l); if (i >= 0 && i < 25) byIdx.set(i, l); else loose.push(l); }); // a later save of the same row wins
    let slot = 0;
    loose.forEach(l => { while (byIdx.has(slot)) slot++; byIdx.set(slot, l); });
    if (!byIdx.size) return false;
    const maxI = Math.max(...byIdx.keys());
    for (let guard = 0; card.querySelectorAll('.setrow').length <= maxI && guard < 25; guard++) {
      const add = card.querySelector('[data-addset]');
      if (!add) break;
      add.click();
    }
    const rows = [...card.querySelectorAll('.setrow')];
    byIdx.forEach((l, i) => {
      const row = rows[i];
      if (!row) return;
      const put = (sel, v) => { const inp = row.querySelector(sel); if (inp) inp.value = num(v) > 0 ? v : ''; };
      put('[data-field=weight]', l.weight);
      put('[data-field=reps]', l.reps);
      put('[data-field=metric]', l.metricValue);
      put('[data-field=rpe]', l.rpe);
      const b = row.querySelector('[data-setcheck]');
      if (b) { b.classList.add('checked'); b.setAttribute('aria-pressed', 'true'); } // restored ticks must not start the rest timer
    });
    markExerciseState(card);
    card.dataset.restored = '1';
    return true;
  }
  function restoreLoggedValues(list, forcedDate) {
    const prog = activeWorkout.program, day = activeWorkout.day;
    const cards = [...list.querySelectorAll('.exercise')], names = new Set(cards.map(c => norm(c.dataset.name)));
    let relevant = (state.logs || []).filter(l => (l.type || 'exercise') === 'exercise' && l.program === prog && l.day === day && l.date && names.has(norm(l.exercise)));
    // opening a workout: the saved session for this week. choosing a date: whatever was saved on that date.
    relevant = forcedDate ? relevant.filter(l => l.date === forcedDate) : relevant.filter(l => Number(l.week) === logWeek());
    if (!relevant.length) return false;
    const date = forcedDate || relevant.reduce((m, l) => (l.date > m ? l.date : m), '');
    const onDate = relevant.filter(l => l.date === date);
    let restored = 0;
    cards.forEach(card => { const logs = onDate.filter(l => norm(l.exercise) === norm(card.dataset.name)); if (logs.length && restoreCard(card, logs)) restored++; });
    if (!restored) return false;
    if ($('logDate')) $('logDate').value = date; // saving now updates that session
    const wk = Number(onDate[onDate.length - 1].week);
    if (forcedDate && wk && $('logWeek')) $('logWeek').value = wk; // so a re-save replaces those logs
    list.insertAdjacentHTML('beforebegin', `<div class="notice restorenote">Showing the numbers you saved on <strong>${esc(fmtDate(date))}</strong>${forcedDate && wk ? ' (Week ' + wk + ')' : ''}. Saving updates that session; it will not add a duplicate.</div>`);
    return true;
  }

  /* ───────────── pre-fill from your most recent entry ───────────── */
  // Rows are only saved when ticked or edited, so the pre-filled numbers become the rows' "original" values:
  // opening the dialog and pressing Save can never log numbers you did not perform.
  function prefillCard(card) {
    if (!cfg().prefillLast || card.dataset.restored === '1' || card.dataset.run === '1' || card.dataset.prefilled) return false;
    const last = lastSession(card.dataset.name, logDateValue());
    if (!last || !last.sets.length) return false;
    card.querySelectorAll('.setrow').forEach((row, i) => {
      const src = last.sets[Math.min(i, last.sets.length - 1)];
      const put = (sel, v, attr) => { const inp = row.querySelector(sel); if (!inp || !(num(v) > 0)) return; inp.value = v; row.dataset[attr] = String(v); };
      put('[data-field=weight]', src.weight, 'originalWeight');
      put('[data-field=reps]', src.reps, 'originalReps');
      put('[data-field=metric]', src.metricValue, 'originalMetric');
    });
    card.dataset.prefilled = last.date;
    return true;
  }
  function prefillNote(list) {
    if (!list.querySelector('.exercise[data-prefilled]')) return;
    list.insertAdjacentHTML('beforebegin', '<div class="notice restorenote prefillnote">Boxes are pre-filled with your most recent entry for each exercise (see "Last time"). Nothing is saved until you tick a set, edit a number or press Save.</div>');
  }
  // Treadmill fields are saved whenever they hold a value, so they are never pre-filled; one tap fills them instead.
  function lastRun(exercise, before) {
    const key = norm(exercise);
    const had = l => norm(l.exercise) === key && l.date && l.date < before && (num(l.duration) > 0 || num(l.distance) > 0 || num(l.speed) > 0);
    let date = '';
    for (const l of state.logs || []) if (had(l) && l.date > date) date = l.date;
    if (!date) return null;
    const rows = (state.logs || []).filter(l => had(l) && l.date === date);
    return { date, log: rows[rows.length - 1] };
  }

  /* ───────────── choosing another date in the log ───────────── */
  function rebuildCard(card) {
    const idx = activeWorkout.items.findIndex(it => it.name === card.dataset.name);
    if (idx < 0) return card;
    const item = activeWorkout.items[idx];
    const tpl = document.createElement('template');
    tpl.innerHTML = workoutItemHTML(item, idx).trim();
    const nc = tpl.content.firstElementChild;
    if (item.swappedFrom) nc.dataset.swappedFrom = item.swappedFrom;
    card.replaceWith(nc);
    bindWorkoutCard(nc);
    return nc;
  }
  function applyDate(list, date) {
    document.querySelectorAll('.restorenote').forEach(n => n.remove());
    [...list.querySelectorAll('.exercise')].forEach(rebuildCard); // cards you removed stay removed; added ones stay
    restoreLoggedValues(list, date);
    list.querySelectorAll('.exercise').forEach(prefillCard);
    list.querySelectorAll('.exercise').forEach(enhanceCard);
    prefillNote(list);
    startSessionUI(list);
    list.dataset.dirty = '';
  }
  function onLogDateChange(list) {
    const date = $('logDate')?.value;
    if (!date) return;
    document.querySelectorAll('[data-date-prompt]').forEach(n => n.remove());
    if (list.dataset.dirty !== '1') { applyDate(list, date); return; }
    list.insertAdjacentHTML('beforebegin', `<div class="notice restorenote" data-date-prompt>You have numbers you have not saved. Load the entries for <strong>${esc(fmtDate(date))}</strong> instead?<div class="btnrow" style="margin:8px 0 0"><button type="button" class="btn primary" data-date-load>Load that date</button><button type="button" class="btn ghost" data-date-keep>Keep what I typed</button></div></div>`);
    const box = document.querySelector('[data-date-prompt]');
    box.querySelector('[data-date-load]').onclick = () => { applyDate(list, $('logDate').value); };
    box.querySelector('[data-date-keep]').onclick = () => box.remove();
  }

  // Saving the same session again must replace its earlier logs, otherwise every set would be counted twice.
  function removeReplacedLogs() {
    const list = $('workoutExercises');
    if (!list || !activeWorkout) return [];
    const date = $('logDate')?.value || localISODate(), week = logWeek(), prog = activeWorkout.program, day = activeWorkout.day;
    const names = new Set([...list.querySelectorAll('.exercise')].map(c => norm(c.dataset.name)));
    const removed = [];
    state.logs = (state.logs || []).filter(l => {
      const hit = (l.type || 'exercise') === 'exercise' && l.program === prog && l.day === day && Number(l.week) === week && l.date === date && names.has(norm(l.exercise));
      if (hit) removed.push(l);
      return !hit;
    });
    return removed;
  }

  /* ───────────── open on today's day (also after midnight / returning to the app) ───────────── */
  let lastSeenDate = localISODate();
  function checkDayRollover() {
    const d = localISODate();
    if (d === lastSeenDate) return;
    lastSeenDate = d;
    selectedDay = dayName(new Date());
    try { renderHome(); } catch (e) { console.error('Training HQ tools', e); }
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) checkDayRollover(); });
  window.addEventListener('focus', checkDayRollover);
  window.addEventListener('pageshow', checkDayRollover);

  /* ───────────── wrappers around app.js ───────────── */
  const baseOpenWorkout = openWorkout;
  openWorkout = function () {
    const r = baseOpenWorkout.apply(this, arguments);
    try { enhanceWorkoutModal(); } catch (e) { console.error('Training HQ tools', e); }
    return r;
  };

  const baseSaveWorkout = saveWorkout;
  saveWorkout = async function () {
    const backup = (state.logs || []).slice();
    const removed = removeReplacedLogs(); // re-saving a session replaces it instead of duplicating it
    const before = prTable(state.logs), start = state.logs.length, sec = sessionSeconds(); // closeModal() inside the base clears the timer
    let r;
    try { r = await baseSaveWorkout.apply(this, arguments); } catch (e) { state.logs = backup; throw e; }
    const added = state.logs.slice(start);
    if (!added.length && removed.length) state.logs = backup; // nothing was saved: keep the old session untouched
    try {
      if (added.length) {
        let touched = false;
        added.forEach(l => {
          const old = removed.filter(o => norm(o.exercise) === norm(l.exercise));
          if (!l.photoNote) { const p = old.find(o => o.photoNote); if (p) { l.photoNote = p.photoNote; touched = true; } }
          const secs = sec > 0 ? sec : num((old.find(o => num(o.sessionSec) > 0) || {}).sessionSec);
          if (secs > 0) { l.sessionSec = secs; touched = true; }
        });
        if (touched) save();
        const prs = detectPRs(before, added);
        if (prs.length) {
          const shown = prs.slice(0, 3).join(' · ') + (prs.length > 3 ? ' · +' + (prs.length - 3) + ' more' : '');
          toastAction('🏆 New PR: ' + shown, 'View', () => navigate('progress'), 9000);
        }
        offerMaxUpdates(added);
      }
    } catch (e) { console.error('Training HQ tools', e); }
    return r;
  };

  const baseCloseModal = closeModal;
  closeModal = function () {
    baseCloseModal.apply(this, arguments);
    stopRest();
    endSession();
    syncWake();
  };

  const baseRenderProgress = renderProgress;
  renderProgress = function () {
    const r = baseRenderProgress.apply(this, arguments);
    try { renderRecords(); renderHeatmap(); renderWeeklyReview(); renderMuscleVolume(); renderBodyLog(); } catch (e) { console.error('Training HQ tools', e); }
    return r;
  };

  const baseRenderProgram = renderProgram;
  renderProgram = function () {
    const r = baseRenderProgram.apply(this, arguments);
    try {
      const row = $('programMeta')?.querySelector('.btnrow');
      if (row && !$('deloadProgramWeek')) {
        row.insertAdjacentHTML('beforeend', '<button class="btn" id="deloadProgramWeek" type="button">⧉ Deload copy</button>');
        $('deloadProgramWeek').onclick = openDeload;
      }
      document.querySelectorAll('.program-day-actions').forEach(a => {
        const day = a.querySelector('[data-editday]')?.dataset.editday;
        if (day && a.querySelector('[data-copyday]') && !a.querySelector('[data-moveday]')) a.insertAdjacentHTML('beforeend', `<button type="button" class="btn ghost" data-moveday="${day}" aria-label="Move ${day} to another day">⇄ Move…</button>`);
      });
      document.querySelectorAll('[data-moveday]').forEach(b => b.onclick = () => openMoveDay(b.dataset.moveday));
      const lib = $('exerciseLibrary');
      if (lib) {
        lib.innerHTML = (state.exerciseLibrary || []).map(x => `<button type="button" class="pill pill-btn" data-muscle-ex="${esc(x)}" title="Change muscle group">${esc(x)} <small>· ${esc(muscleOf(x))}</small></button>`).join('');
        lib.querySelectorAll('[data-muscle-ex]').forEach(b => b.onclick = () => openMuscleEditor(b.dataset.muscleEx));
      }
    } catch (e) { console.error('Training HQ tools', e); }
    return r;
  };

  const baseRenderSettings = renderSettings;
  renderSettings = function () {
    const r = baseRenderSettings.apply(this, arguments);
    try { renderToolSettings(); } catch (e) { console.error('Training HQ tools', e); }
    return r;
  };

  const baseRenderHome = renderHome;
  renderHome = function () {
    const r = baseRenderHome.apply(this, arguments);
    try { updateBackupUI(); } catch (e) { console.error('Training HQ tools', e); }
    return r;
  };

  const baseExportJSON = exportJSON;
  exportJSON = function () {
    const r = baseExportJSON.apply(this, arguments);
    try { localStorage.setItem('trainingHQ_lastExport', String(Date.now())); } catch (e) { /* storage unavailable */ }
    updateBackupUI();
    return r;
  };
  if ($('exportJson')) $('exportJson').onclick = exportJSON; // app.js bound the original by reference

  bindToolSettings();
  renderToolSettings();
  if (typeof compressDashboardPanels === 'function') compressDashboardPanels(); // wraps the cards added in index.html

  // exposed for the browser tests
  window.THQ = { cfg, plateBreakdown, fmtPlates, prTable, detectPRs, muscleOf, lastSession, startRest, stopRest, GROUPS, scaleItemForDeload, createDeloadWeek, warmupSets, rpeAdvice, maxProposals, moveDay, updateBackupUI, exerciseSessions };
})();
