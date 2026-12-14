// app/session.js — Max Gainz active-session state and pure session logic.
// Priority 7, slice 3 (pure parts only). Moved verbatim from index.html (no
// behaviour change).
//
// Edit THIS file, then run `python3 tools/bundle.py`: it is copied into a
// marked region at the top of index.html's script, directly after app/sync.js
// (the app still ships as one file). Gate 35 fails if the copy drifts, and
// loads this file ON ITS OWN in jsc to test it.
//
// What is here: the declarations of the running workout's state (one place to
// read its shape), and the session logic that needs no page — last-time sets,
// set deltas, repeat-set values, a set's default weight, what the weight
// control shows, next-step text, Epley 1RM, the cooldown picker and the
// trained-groups query. Classic script: top-level declarations are shared
// globals, exactly as before. Load time only runs the initialisers below
// (literals); nothing here touches the DOM.
//
// Slice 3b added the STATE TRANSITIONS the page calls (no DOM here):
//   _resetSessionLog   — every start path (ULF, PPL, custom, HIIT)
//   _recordSetValues   — reps / weight / optional RPE (rep modal, typed sets,
//                        repeat set, swipe-to-log)
//   _markSetDone       — done-set list, set count, completion timestamp
//   _buildSessionRecord— what finishSession saves (duration, volume, setLog,
//                        topLifts); pure, inputs passed in
//   _changedWorkingWeights — the working weights it changes (logged, different)
//   _sessionPhase / _loggedSetCount — what _activeSessionInfo reports
//   _sessionSnapshot / _snapshotProblem / _applySessionSnapshot — the running
//                        workout kept on the device across a restart (Batch A)
//   _insertSessionExercise — an exercise added mid-list (swap after logged sets)
//   _lastSessionOfDay / _doneRowText — Today's list once the day is done
//                        (what was logged, not the rotated plan)
// The page still owns timers, the DOM, toasts, XP, saving and navigation, and
// the timed / core-circuit / AMRAP paths that write sets their own way.
//
// RUN-TIME dependencies on index.html (never at load time):
//   _sessionTrainedGroups → getSplits (typeof-guarded)
// Everything else here is pure (inputs in, values out), a declaration, or a
// transition that only touches the state declared below.

// ═══ Running-workout state (declarations moved from STATE / SESSION STATE) ═══
let sessDay=null,sessExs=[],curIdx=0,setsDone={},repsLogged={},sessTimeSec=0,sessInterval=null,restInterval=null,restSec=0,totalSets=0;
let pendingRepSetIdx=-1;
let rpeLogged={};       // {exIdx: {setIdx: rpe 6-10}} — optional effort capture
let _pendingRPE=null;   // RPE selected in the open rep modal (null = unset)
var _activeSessionOwner = null; // uid that owned the running workout at sign-out
let sessStartTime = null;
let sessProgKey = null; // programme identity of the running session ('ULF','PPL','library:<id>','custom','hiit')
let supersets = {};
let warmupShown = {};
let warmupDone = {};
// Per-set completion timestamps: { exerciseIdx: { setIdx: ms } }. Used by Rest Time Analysis.
let setTimestamps = {};
// Exercises whose sets were written by a workout clock (EMOM, Tabata,
// Core/Timed, block classes) rather than typed: { exerciseIdx: true }.
let autoLogged = {};
let equipOverride = {};
let setWeights = {};
let exSetTimerInterval = null; // for timed exercise sets

// ── Phase 1: per-set "last time", repeat-set and post-set feedback ─────────
// All pure (inputs in, values out — no globals, no DOM) so tests/check.py
// gate 10 can run them in JXA. Read-only over history: no data-format change.

// One setLog entry → [{w, r}] per logged set. setLog.reps / setWeights are
// dense copies of index-keyed objects, so alignment with today's set index is
// best effort. Older rows have no setWeights: fall back to the top weight.
// Bodyweight moves report w:0. r is null when the stored value isn't a number.
function _lastSetsFromLog(entry){
  if(!entry || !Array.isArray(entry.reps)) return [];
  const sw = Array.isArray(entry.setWeights) ? entry.setWeights : null;
  const top = Number(entry.weight) || 0;
  return entry.reps.map((r, i) => {
    const rn = Number(r);
    const wi = sw ? Number(sw[i]) : NaN;
    // Bodyweight moves can carry added load (BW +10): keep whatever was recorded.
    const w = wi > 0 ? wi : top;
    return { w: w > 0 ? w : 0, r: (Number.isFinite(rn) && rn > 0) ? rn : null };
  });
}

// Newest session whose setLog has any of `names` (alias list, priority order)
// → {date, sets:[{w,r}], bw}. null when there's no history.
function getLastSessionSets(sessions, names){
  if(!Array.isArray(sessions) || !Array.isArray(names) || !names.length) return null;
  let best = null, bestT = -Infinity;
  for(const s of sessions){
    if(!s || !s.setLog || s.manualActivity) continue;
    const key = names.find(n => s.setLog[n]);
    if(!key) continue;
    const t = new Date(s.date).getTime();
    if(!(t > bestT)) continue;
    best = { s, key }; bestT = t;
  }
  if(!best) return null;
  const entry = best.s.setLog[best.key];
  return { date: best.s.date, sets: _lastSetsFromLog(entry), bw: !!entry.bw };
}

function _fmtKg(n){ return String(Math.round(Number(n) * 100) / 100); }

// What changed vs the same set last time. cur/prev = {w, r}; prev may be null.
// opts = {bw, timed}. Returns {text, dir} with dir ∈ up|down|same|mixed|new.
function _setDeltaText(cur, prev, opts){
  const o = opts || {};
  if(!cur || !(Number(cur.r) > 0)) return { text: '', dir: 'new' };
  if(!prev || !(Number(prev.r) > 0)) return { text: 'No matching set last time to compare', dir: 'new' };
  const unit = o.timed ? ' s' : '';
  const dr = Number(cur.r) - Number(prev.r);
  // Bodyweight compares added load (BW +10 vs BW +5) only when both sets carried some.
  const useW = !o.timed && Number(prev.w) > 0 && Number(cur.w) > 0;
  const dw = useW ? Math.round((Number(cur.w) - Number(prev.w)) * 100) / 100 : 0;
  const parts = [];
  if(dw) parts.push((dw > 0 ? '+' : '−') + _fmtKg(Math.abs(dw)) + ' kg');
  if(dr){
    if(o.timed) parts.push((dr > 0 ? '+' : '−') + Math.abs(dr) + unit);
    else parts.push((dr > 0 ? '+' : '−') + Math.abs(dr) + (Math.abs(dr) === 1 ? ' rep' : ' reps'));
  }
  // The set chip already shows the weight and reps, so don't repeat them.
  if(!parts.length) return { text: 'Matched last time', dir: 'same' };
  let dir;
  if((dw > 0 && dr >= 0) || (dw === 0 && dr > 0)) dir = 'up';
  else if((dw < 0 && dr <= 0) || (dw === 0 && dr < 0)) dir = 'down';
  else dir = 'mixed';
  return { text: parts.join(', ') + ' vs last time', dir };
}

// First set index not yet logged (0..sets-1), or -1 when all are done.
function _nextOpenSetIdx(done, sets){
  const d = Array.isArray(done) ? done : [];
  for(let i = 0; i < (Number(sets) || 0); i++) if(!d.includes(i)) return i;
  return -1;
}

// Values "Repeat previous set" would log for set `setIdx`.
// Set > 0: the latest earlier set logged THIS session. Set 0 (or nothing
// logged yet): the same set last time. null = nothing to repeat.
// sessReps / sessWts are this exercise's index-keyed objects.
function _repeatSetValues(setIdx, sessReps, sessWts, lastSets, plannedW, bw){
  const R = sessReps || {}, W = sessWts || {};
  for(let j = setIdx - 1; j >= 0; j--){
    const r = Number(R[j]);
    if(r > 0){
      const w = Number(W[j]);
      // bw moves keep their added load (BW +10) exactly like the rep modal does.
      return { r, w: w > 0 ? w : (Number(plannedW) || 0), src: 'session', from: j };
    }
  }
  const p = Array.isArray(lastSets) ? lastSets[setIdx] : null;
  if(p && Number(p.r) > 0) return { r: Number(p.r), w: Number(p.w) || 0, src: 'last', from: setIdx };
  return null;
}

// The weight the rep modal and swipe-to-log start set `setIdx` at — and the
// weight an open set's chip shows once a set is logged, so the two agree.
// A logged set keeps its own weight (bodyweight: its added load, even none):
// editing it must not copy the set before it. An open set uses `nextW` when
// one was chosen with − / + since the last set was logged; otherwise it
// carries the latest earlier set logged this session (what Repeat copies):
// set 3 follows a 95 kg set 2 even when the plan said 92.5. Nothing to carry
// → the planned weight, passed through as given.
function _setWeightDefault(setIdx, isDone, sessReps, sessWts, plannedW, bw, nextW){
  const own = Number((sessWts || {})[setIdx]);
  if(isDone && (own > 0 || (bw && own === 0))) return own;
  if(!isDone && typeof nextW === 'number' && nextW >= 0) return nextW;
  const c = _repeatSetValues(setIdx, sessReps, sessWts, null, plannedW, bw);
  return c && c.w > 0 ? c.w : plannedW;
}

// What the big weight control shows for one exercise. Before its first set:
// the plan ('plan'; the page labels it recommended / adjusted / last session).
// After it: the next open set and the weight that set will use ('next'; − / +
// change it through nextW). Every set done: the last set's weight ('done').
function _weightStepperState(sets, done, sessReps, sessWts, plannedW, bw, nextW){
  const D = Array.isArray(done) ? done : [];
  const open = _nextOpenSetIdx(D, sets);
  if(!D.length) return { mode: 'plan', setIdx: open, w: plannedW };
  if(open >= 0) return { mode: 'next', setIdx: open, w: _setWeightDefault(open, false, sessReps, sessWts, plannedW, bw, nextW) };
  return { mode: 'done', setIdx: -1, w: _setWeightDefault(Math.max.apply(null, D) + 1, false, sessReps, sessWts, plannedW, bw, null) };
}

// The next-step line shown after a set. info = {nextSetNo, totalSets, w,
// reps, restSecs, bw, timed, nextExName, suggestW}. Plain text (caller escapes).
function _nextStepText(info){
  const i = info || {};
  if(i.nextSetNo){
    let what;
    if(i.timed) what = (i.reps || '') ;
    else if(!(Number(i.w) > 0)) what = (i.reps ? i.reps + ' reps' : '');
    else what = (i.bw ? 'BW +' : '') + _fmtKg(i.w) + ' kg × ' + (i.reps || '');
    let t = 'Next: set ' + i.nextSetNo + ' of ' + i.totalSets + (what ? ' · ' + what : '');
    if(Number(i.suggestW) > 0 && Number(i.suggestW) !== Number(i.w)) t += ' (or try ' + _fmtKg(i.suggestW) + ' kg)';
    if(Number(i.restSecs) > 0) t += ' after ' + i.restSecs + ' s rest';
    return t;
  }
  if(i.nextExName) return 'Exercise done · Next: ' + i.nextExName;
  return 'All exercises done · Finish when ready';
}

// Epley 1RM estimate: weight × (1 + reps/30)
function calc1RM(weight, reps){
  if(!weight || !reps || reps < 1) return weight;
  return weight * (1 + reps / 30);
}

// ── Cooldown picker + trained groups (moved from FINISH SESSION + OPTIONAL COOLDOWN) ──
// Pure: pick `count` stretches covering the trained groups, cycling round-
// robin across the groups for even coverage; unique picks only. seed rotates
// the starting pick within each group so repeat days vary a little.
function _buildCooldown(groups, seed, lib, count, weights){
  const L = Array.isArray(lib) ? lib : [];
  const n = (typeof count === 'number' && count > 0) ? count : 6;
  let gs = Array.isArray(groups) ? groups.filter(g => ['push','pull','legs','core'].indexOf(g) >= 0) : [];
  if(!gs.length) gs = ['push','pull','legs','core'];
  const s = Math.abs(Math.floor(Number(seed) || 0));
  const byGroup = {};
  gs.forEach(g => { byGroup[g] = L.filter(x => x && Array.isArray(x.groups) && x.groups.indexOf(g) >= 0); });
  // Per-group quotas ∝ trained volume share (equal when no weights supplied),
  // largest-remainder rounding, every group guaranteed ≥1. A leg-dominant day
  // gets a leg-dominant cooldown instead of a flat round-robin.
  const w = {};
  let wSum = 0;
  gs.forEach((g, i) => { const v = (weights && typeof weights[g] === 'number' && weights[g] > 0) ? weights[g] : 1; w[g] = v; wSum += v; });
  const quota = {}, frac = [];
  let assigned = 0;
  gs.forEach(g => { const exact = n * w[g] / wSum; quota[g] = Math.max(1, Math.floor(exact)); assigned += quota[g]; frac.push([exact - Math.floor(exact), g]); });
  frac.sort((a, b) => b[0] - a[0]);
  for(let i = 0; assigned < n && i < frac.length; i++){ quota[frac[i][1]]++; assigned++; }
  const out = [], used = new Set(), idx = {};
  gs.forEach(g => { idx[g] = (byGroup[g] || []).length ? s % byGroup[g].length : 0; });
  const sorted = gs.slice().sort((a, b) => w[b] - w[a]);
  for(const g of sorted){
    const pool = byGroup[g] || [];
    let taken = 0;
    for(let k = 0; k < pool.length && taken < quota[g] && out.length < n; k++){
      const cand = pool[(idx[g] + k) % pool.length];
      if(!used.has(cand.slug)){ used.add(cand.slug); out.push(cand); taken++; }
    }
  }
  // Top up from the whole library when the targeted pools ran dry, so a
  // push-only day still gets a full-length cooldown.
  for(let k = 0; out.length < n && k < L.length; k++){
    const cand = L[(s + k) % L.length];
    if(cand && cand.slug && !used.has(cand.slug)){ used.add(cand.slug); out.push(cand); }
  }
  return out;
}

// Which broad groups did this session actually train? Sets logged → those
// exercises; nothing logged yet → every planned exercise.
function _sessionTrainedGroups(){
  const weights = {};
  const add = (name) => {
    const sp = (typeof getSplits === 'function') ? getSplits(name) : null;
    if(sp) sp.forEach(x => { if(x && x.f >= 0.3) weights[x.cat] = (weights[x.cat] || 0) + x.f; });
  };
  let any = false;
  sessExs.forEach((ex, i) => { if((setsDone[i]||[]).length > 0){ add(ex.name); any = true; } });
  if(!any) sessExs.forEach(ex => add(ex.name));
  return { groups: Object.keys(weights), weights };
}

// ═══ Transitions (Priority 7 slice 3b) ═══
// Fresh per-workout log. Called by every start path; the page then sets
// sessDay / sessExs / sessStartTime and its own window flags.
function _resetSessionLog(){
  curIdx = 0; setsDone = {}; repsLogged = {}; rpeLogged = {}; _pendingRPE = null; totalSets = 0; sessTimeSec = 0;
  supersets = {}; warmupShown = {}; warmupDone = {}; equipOverride = {}; setWeights = {}; setTimestamps = {}; autoLogged = {};
}
// Record a set's reps and weight. rpe: a number stores it, null clears it,
// undefined leaves any stored RPE alone (callers that don't manage RPE).
function _recordSetValues(exIdx, setIdx, reps, weight, rpe){
  if(!repsLogged[exIdx]) repsLogged[exIdx] = {};
  if(!setWeights[exIdx]) setWeights[exIdx] = {};
  repsLogged[exIdx][setIdx] = reps;
  setWeights[exIdx][setIdx] = weight;
  if(rpe === undefined) return;
  if(!rpeLogged[exIdx]) rpeLogged[exIdx] = {};
  if(rpe != null) rpeLogged[exIdx][setIdx] = rpe;
  else delete rpeLogged[exIdx][setIdx];
}
// A target measured in seconds ("40s", "20s on/10s off", or a block-class
// exercise with a duration) rather than reps.
function _isTimedTarget(ex){
  return !!(ex && (Number(ex.duration) > 0 || /^\s*\d+\s*s(ec(ond)?s?)?\b/i.test(String(ex.reps == null ? '' : ex.reps))));
}
// A workout clock finished one work interval of exercise exIdx: count it as a
// set. Nobody types a number in these formats, so the value is the TARGET —
// seconds worked for a timed move (`secs`, else the exercise's own time), the
// rep target otherwise. No timestamp: these gaps are not rest between sets.
function _logClockSet(exIdx, secs){
  const ex = sessExs[exIdx];
  if(!ex) return false;
  // A rest slot in a rotation ("Rest / Active Recovery") is not a set.
  if(/^\s*rest\b/i.test(String(ex.name || ''))) return false;
  if(!setsDone[exIdx]) setsDone[exIdx] = [];
  const n = setsDone[exIdx].length;
  const val = _isTimedTarget(ex)
    ? (Number(secs) > 0 ? Number(secs) : (Number(ex.duration) || parseInt(String(ex.reps)) || 0))
    : (parseInt(String(ex.reps == null ? '' : ex.reps)) || 0);
  const w = (typeof ex.weight === 'number' && isFinite(ex.weight) && ex.weight > 0) ? ex.weight : 0;
  if(val > 0) _recordSetValues(exIdx, n, val, w);
  setsDone[exIdx].push(n);
  totalSets++;
  autoLogged[exIdx] = true;
  return true;
}
// Mark a set done. Returns true the first time (counts it once); the
// completion time is kept from the first mark.
function _markSetDone(exIdx, setIdx, nowMs){
  if(!setsDone[exIdx]) setsDone[exIdx] = [];
  const isNew = !setsDone[exIdx].includes(setIdx);
  if(isNew){ setsDone[exIdx].push(setIdx); totalSets++; }
  if(!setTimestamps[exIdx]) setTimestamps[exIdx] = {};
  if(setTimestamps[exIdx][setIdx] === undefined) setTimestamps[exIdx][setIdx] = nowMs;
  return isNew;
}
// Pure: 'idle' (no workout on screen), 'active', or 'finished' (Finish ran;
// the Session tab may still show while the summary is open).
function _sessionPhase(tabShown, finalized){
  if(!tabShown) return 'idle';
  return finalized === true ? 'finished' : 'active';
}
// Pure: sets logged across every exercise.
function _loggedSetCount(done){
  let sets = 0;
  Object.keys(done || {}).forEach(k => { if(Array.isArray(done[k])) sets += done[k].length; });
  return sets;
}

// ── Keeping the running workout across a restart ──────────────────────────
// The workout used to live only in memory: iOS closing the app in the
// background, a reload or a crash lost every set logged so far. While a
// set-based workout runs, the page keeps this snapshot on the device
// (index.html: _saveActiveSnapshot) and puts it back at start-up
// (_restoreActiveSession). Clock-run HIIT workouts are left out: their timers
// cannot be resumed part-way.
const ACTIVE_SNAP_KEY = 'maxgainz_workout_v1';
const ACTIVE_SNAP_MAX_AGE = 24 * 3600 * 1000;   // unchanged this long: abandoned, not restored
// The snapshot: this file's state plus `extra`, the page's part —
// { uid, now, onScreen, notes, circuit, roundLogs, abs, groups, adhoc, warmup, prShown }.
function _sessionSnapshot(extra){
  const x = extra || {};
  return {
    v: 1, uid: x.uid || null, savedAt: Number(x.now) || 0, onScreen: !!x.onScreen,
    sessDay, sessProgKey, sessExs, curIdx, setsDone, repsLogged, rpeLogged, setWeights, setTimestamps,
    autoLogged, equipOverride, supersets, warmupShown, warmupDone, totalSets, sessStartTime,
    notes: x.notes || {}, circuit: x.circuit || [], roundLogs: x.roundLogs || {}, abs: x.abs || {},
    groups: x.groups || [], adhoc: !!x.adhoc, warmup: x.warmup || null, prShown: x.prShown || []
  };
}
// Why snapshot `s` cannot be restored for account `uid` at `now`: '' when it can.
// 'shape' (not a workout), 'account' (someone else's, or nobody signed in),
// 'clock' (a HIIT workout), 'age' (abandoned, or saved "in the future").
function _snapshotProblem(s, uid, now){
  if(!s || typeof s !== 'object' || s.v !== 1) return 'shape';
  if(!uid || s.uid !== uid) return 'account';
  if(typeof s.sessDay !== 'string' || typeof s.sessStartTime !== 'number' || !Array.isArray(s.sessExs) || !s.sessExs.length
    || !s.sessExs.every(e => e && typeof e === 'object' && typeof e.name === 'string')) return 'shape';
  if(s.sessProgKey === 'hiit') return 'clock';
  if(!(now - s.savedAt < ACTIVE_SNAP_MAX_AGE) || s.savedAt > now + 60000) return 'age';
  return '';
}
// Put a snapshot's workout back into the state above (check it with
// _snapshotProblem first). Returns the page's part, every field defaulted.
function _applySessionSnapshot(s){
  const obj = v => (v && typeof v === 'object' && !Array.isArray(v)) ? v : {};
  const arr = v => Array.isArray(v) ? v : [];
  sessDay = s.sessDay; sessProgKey = s.sessProgKey || null; sessExs = s.sessExs;
  curIdx = Math.min(Math.max(0, Math.floor(Number(s.curIdx)) || 0), sessExs.length - 1);
  setsDone = obj(s.setsDone); repsLogged = obj(s.repsLogged); rpeLogged = obj(s.rpeLogged); setWeights = obj(s.setWeights);
  setTimestamps = obj(s.setTimestamps); autoLogged = obj(s.autoLogged); equipOverride = obj(s.equipOverride);
  supersets = obj(s.supersets); warmupShown = obj(s.warmupShown); warmupDone = obj(s.warmupDone);
  totalSets = (typeof s.totalSets === 'number' && s.totalSets >= 0) ? s.totalSets : _loggedSetCount(setsDone);
  sessStartTime = s.sessStartTime; sessTimeSec = 0; _pendingRPE = null; pendingRepSetIdx = -1;
  return { onScreen: !!s.onScreen, notes: obj(s.notes), circuit: arr(s.circuit), roundLogs: obj(s.roundLogs), abs: obj(s.abs),
    groups: arr(s.groups), adhoc: !!s.adhoc, warmup: arr(s.warmup), prShown: arr(s.prShown) };
}

// Put exercise `ex` into the running workout at position `at`. Everything kept
// by exercise position moves up one for the exercises after it, so their
// logged sets stay theirs; `groups` (the page's superset groups) get the same
// shift, and the current exercise stays current. Returns `ex`'s position.
function _insertSessionExercise(at, ex, groups){
  const i = Math.max(0, Math.min(Math.floor(Number(at)) || 0, sessExs.length));
  const up = d => {
    const out = {};
    Object.keys(d || {}).forEach(k => { const n = parseInt(k, 10); out[n >= i ? n + 1 : n] = d[k]; });
    return out;
  };
  setsDone = up(setsDone); repsLogged = up(repsLogged); rpeLogged = up(rpeLogged); setWeights = up(setWeights);
  setTimestamps = up(setTimestamps); autoLogged = up(autoLogged); equipOverride = up(equipOverride);
  warmupShown = up(warmupShown); warmupDone = up(warmupDone); supersets = up(supersets);
  (groups || []).forEach(g => { if(g && Array.isArray(g.exerciseIndices)) g.exerciseIndices = g.exerciseIndices.map(n => n >= i ? n + 1 : n); });
  sessExs.splice(i, 0, ex);
  if(curIdx >= i) curIdx++;
  return i;
}
// Pure: the record finishSession saves. The body is finishSession's own code,
// unchanged: its inputs arrive as locals named exactly like the globals.
// Returns { dMin, volume, setLog, topLifts }.
function _buildSessionRecord(input){
  const { sessExs, setsDone, repsLogged, setWeights, setTimestamps, rpeLogged, equipOverride, _exerciseNotes, sessTimeSec } = input;
  const autoLogged = input.autoLogged || {};
  const dMin=Math.max(1,Math.round(sessTimeSec/60));
  let volume=0;
  sessExs.forEach((ex,i)=>{
    const done=(setsDone[i]||[]).length;
    if(done>0){
      const rl=repsLogged[i]||{}, sw=setWeights[i]||{};
      for(let s=0;s<done;s++){
        // Same sanitising as the setLog weight below: object/string weights
        // (some HIIT definitions) count as 0 instead of making volume NaN.
        const _w=sw[s]||ex.weight||0;
        const w=(typeof _w==='number'&&isFinite(_w)&&_w>=0)?_w:0;
        const r=rl[s]||parseInt((ex.reps||'8').split('–')[0])||8;
        volume+=w*r;
      }
    }
  });
  // console.log('finishSession: step 4 - setLog');
  // topLifts is computed AFTER setLog (below) so it uses each exercise's
  // actual logged top-set weight, not sessExs[i].weight (the planned value,
  // which is stale once the user amends weight per-set during logging).
  const setLog={};
  sessExs.forEach((ex,i)=>{
    const done=(setsDone[i]||[]).length;
    const rl=repsLogged[i]||{}, sw=setWeights[i]||{};
    if(done>0){
      // Per-set rest deltas in seconds: gap between consecutive set completions, minus the working set itself
      // Approximation: rest = (t[k] - t[k-1]) - estimated_working_seconds. We just store the raw deltas
      // (between consecutive completions) — they include the next set's working time, but for averaging
      // across many sets the working time is roughly constant and the trend is what matters.
      const ts = setTimestamps[i] || {};
      const sortedKeys = Object.keys(ts).map(k => parseInt(k)).sort((a,b)=>a-b);
      const restSecs = [];
      for(let k = 1; k < sortedKeys.length; k++){
        const dt = (ts[sortedKeys[k]] - ts[sortedKeys[k-1]]) / 1000;
        if(dt > 0 && dt < 600) restSecs.push(Math.round(dt)); // sanity: drop > 10min outliers
      }
      // Sanitize weight to a non-negative finite number. HIIT exercise
      // definitions sometimes set weight to objects ({kg:"12-15"}) or strings
      // ("bodyweight") — storing those would NaN-poison muscle balance.
      // Also sanitize each entry in setWeights (per-set logged weights).
      const _exWPlanned = (typeof ex.weight === 'number' && isFinite(ex.weight) && ex.weight >= 0) ? ex.weight : 0;
      const _swArr = Object.values(sw).map(v => (typeof v === 'number' && isFinite(v) && v >= 0) ? v : 0);
      // Representative weight for this exercise this session = the heaviest
      // set ACTUALLY logged. Weight amendments made while logging (e.g. the
      // user drops a planned 90kg bench to 80kg per set) live only in
      // setWeights — ex.weight keeps the planned value forever. Recording
      // ex.weight here mis-stored the session weight (summary showed 90kg
      // while the sets were logged at 80kg) AND created false PBs (a 90kg
      // "personal best" that never happened). Derive from the logged sets;
      // fall back to the planned weight only when no per-set weight was
      // captured. Bodyweight moves stay 0.
      const _loggedW = _swArr.filter(w => w > 0);
      const _exW = _loggedW.length ? Math.max(..._loggedW) : _exWPlanned;
      const _rpeArr = rpeLogged[i] ? Object.values(rpeLogged[i]).filter(v => typeof v === 'number' && v > 0) : [];
      // ord = position in the session's exercise list = performed order.
      // setLog is a name-keyed object; when round-tripped through Supabase
      // (jsonb), Postgres normalizes object key order by (length, bytewise),
      // scrambling the displayed exercise order on reload. Storing ord as a
      // NUMBER inside each value survives jsonb intact, so order-sensitive
      // views can re-sort by it. (Array/number values keep their order in
      // jsonb; only object KEY order is normalized.)
      const _entry={ord:i,sets:done,reps:Object.values(rl),weight:_exW,bw:!!ex.bw,setWeights:_swArr,equipOverride:equipOverride[i]||null,note:_exerciseNotes[ex.name]||null,restSecs:restSecs.length?restSecs:undefined,...(_rpeArr.length?{rpe:_rpeArr}:{})};
      // timed = the numbers in reps are seconds; auto = a workout clock logged
      // them (targets, not a count). Both only change how history words them.
      if(_isTimedTarget(ex)) _entry.timed=true;
      if(autoLogged[i]) _entry.auto=true;
      // The same exercise can sit in the list more than once (block classes
      // repeat their circuit). setLog is keyed by name, so add to the entry
      // instead of letting the last occurrence replace the others.
      const _prev=setLog[ex.name];
      if(_prev){
        _prev.sets+=done; _prev.reps=_prev.reps.concat(_entry.reps); _prev.setWeights=_prev.setWeights.concat(_swArr);
        _prev.weight=Math.max(_prev.weight,_exW);
        if(_entry.restSecs) _prev.restSecs=(_prev.restSecs||[]).concat(_entry.restSecs);
        if(_entry.rpe) _prev.rpe=(_prev.rpe||[]).concat(_entry.rpe);
        if(_entry.timed) _prev.timed=true;
        if(_entry.auto) _prev.auto=true;
      } else setLog[ex.name]=_entry;
    }
  });
  // Top lifts for the summary header / share card — derived from the
  // corrected setLog (actual logged top-set weights), excluding bodyweight.
  const topLifts = Object.entries(setLog)
    .filter(([, e]) => !e.bw && e.weight > 0)
    .map(([name, e]) => ({ name, weight: e.weight }))
    .sort((a, b) => b.weight - a.weight)
    .slice(0, 2);
  return { dMin, volume, setLog, topLifts };
}
// Pure: the working weights a finished session changes — each exercise with at
// least one logged set whose weight differs from the saved one. An exercise
// left undone keeps its saved weight, and only these changes are uploaded: a
// device whose page loaded hours ago must not send back every weight it holds
// (that undid progressions made on another device meanwhile).
function _changedWorkingWeights(sessExs, setsDone, saved){
  const out = {};
  (Array.isArray(sessExs) ? sessExs : []).forEach((ex, i) => {
    if(!ex || typeof ex.name !== 'string' || !ex.name || ex.name.startsWith('__')) return;
    const done = setsDone && setsDone[i];
    const w = ex.weight;
    if(!Array.isArray(done) || !done.length || typeof w !== 'number' || !isFinite(w) || w <= 0) return;
    if(!(saved && Object.prototype.hasOwnProperty.call(saved, ex.name) && saved[ex.name] === w)) out[ex.name] = w;
  });
  return out;
}

// ── AMRAP sessions: what the circuit was ───────────────────────────────────
// An AMRAP logs ROUNDS, and stores them as the "sets" of the circuit's first
// exercise (so set counts and XP stay one-per-round). On its own that record
// says nothing about the rest of the circuit, so finishSession attaches the
// circuit to that first setLog entry as `amrap`. It lives INSIDE setLog
// because set_log is the only free-form column the cloud keeps.
function _amrapMeta(minutes, exs, rounds){
  return {
    ...(typeof rounds === 'number' && rounds >= 0 ? { rounds } : {}),   // every exercise now holds a set per round, so say it outright
    minutes: Number(minutes) > 0 ? Number(minutes) : 0,
    circuit: (exs || []).filter(ex => ex && ex.name).map(ex => ({
      name: String(ex.name),
      reps: String(ex.reps == null ? '' : ex.reps),
      weight: (typeof ex.weight === 'number' && isFinite(ex.weight) && ex.weight > 0) ? ex.weight : 0,
      bw: !!ex.bw
    }))
  };
}

// What a saved session says about its AMRAP: { rounds, minutes, circuit, exact }
// or null when it is not one. `exact` = the circuit was saved with the session.
// Sessions saved before that existed fall back to the workout's definition
// (`hiitList`, matched by name): right unless an exercise was swapped that day.
function _sessAmrapInfo(s, hiitList){
  if(!s || s.manualActivity) return null;
  const log = (s.setLog && typeof s.setLog === 'object') ? s.setLog : {};
  const keys = Object.keys(log);
  for(const k of keys){
    const e = log[k];
    if(e && e.amrap && Array.isArray(e.amrap.circuit) && e.amrap.circuit.length){
      return { rounds: typeof e.amrap.rounds === 'number' ? e.amrap.rounds : (Number(e.sets) || 0), minutes: Number(e.amrap.minutes) || 0, circuit: e.amrap.circuit, exact: true };
    }
  }
  if(keys.length > 1) return null;
  const def = (hiitList || []).find(h => h && h.name === s.day && h.amrapMinutes && Array.isArray(h.exercises) && h.exercises.length);
  if(!def) return null;
  const circuit = _amrapMeta(def.amrapMinutes, def.exercises).circuit;
  // The one entry is the circuit's first exercise under the name it was done as.
  if(keys.length === 1 && circuit[0]) circuit[0] = Object.assign({}, circuit[0], { name: keys[0] });
  return { rounds: keys.length ? (Number(log[keys[0]].sets) || 0) : 0, minutes: Number(def.amrapMinutes) || 0, circuit, exact: false };
}

// ── Core circuit ("Abdominal Work" on a strength day) ──────────────────────
// It is logged as rounds of one exercise, so on its own the record does not
// say which three moves the circuit was or how each round went. This is saved
// on that setLog entry as `circuit`:
//   { exercises:[{ name, reps, timed }], rounds:[[status per exercise], …] }
// status: 'completed' | 'partial' | 'failed'. Only rounds in `doneRounds`
// (the round indices marked done this session) are kept.
function _coreCircuitMeta(exs, roundLogs, doneRounds){
  const list = (exs || []).filter(e => e && e.name);
  if(!list.length) return null;
  const ok = { completed: 1, partial: 1, failed: 1 };
  const rounds = (doneRounds || []).slice().sort((a, b) => a - b).map(r => {
    const row = (roundLogs && roundLogs[r]) || [];
    return list.map((e, i) => {
      const a = row[i] && row[i].actual;
      const st = (a && typeof a === 'object') ? a.status : a;
      return ok[st] ? st : 'completed';
    });
  });
  return { exercises: list.map(e => ({ name: String(e.name), reps: String(e.reps == null ? '' : e.reps), timed: !!e.isTimer })), rounds };
}
// Sets a saved circuit is worth: one per move per round, except moves marked
// missed (a move that was not done is not a set).
function _coreCircuitSetCount(circuit){
  const rounds = (circuit && Array.isArray(circuit.rounds)) ? circuit.rounds : [];
  return rounds.reduce((n, r) => n + (Array.isArray(r) ? r.filter(st => st !== 'failed').length : 0), 0);
}
// "3/3 rounds" or "2 done · 1 partial" for exercise i of a saved circuit.
function _coreCircuitStatusText(circuit, i){
  const rounds = (circuit && Array.isArray(circuit.rounds)) ? circuit.rounds : [];
  if(!rounds.length) return '';
  const n = { completed: 0, partial: 0, failed: 0 };
  rounds.forEach(r => { const st = r && r[i]; n[n[st] === undefined ? 'completed' : st]++; });
  if(n.completed === rounds.length) return rounds.length + '/' + rounds.length + ' rounds';
  return [n.completed ? n.completed + ' done' : '', n.partial ? n.partial + ' partial' : '', n.failed ? n.failed + ' missed' : ''].filter(Boolean).join(' · ');
}

// One line per circuit exercise, e.g. "10 reps · 20kg" / "10 reps · bodyweight".
function _amrapTargetText(c){
  const reps = String((c && c.reps) || '').trim();
  const load = (c && c.weight > 0) ? c.weight + 'kg' : ((c && c.bw) ? 'bodyweight' : '');
  return [reps, load].filter(Boolean).join(' · ');
}

// One setLog entry in a few characters: "8/8/6r @ 80kg", "8 × 20s · BW",
// "5 × 12r @ 12kg", or "3 sets" when no numbers were kept.
function _setsSummaryText(v){
  if(!v) return '';
  const reps = Array.isArray(v.reps) ? v.reps : [];
  const unit = v.timed ? 's' : 'r';
  const load = Number(v.weight) > 0 ? ' @ ' + v.weight + 'kg' : (v.bw ? ' · BW' : '');
  const n = Number(v.sets) || 0;
  if(!reps.length) return n + ' set' + (n === 1 ? '' : 's') + load;
  const same = reps.every(r => r === reps[0]);
  return ((same && reps.length > 3) ? reps.length + ' × ' + reps[0] + unit : reps.join('/') + unit) + load;
}

// Today once the day's workout is done lists what was LOGGED: the plan has
// already rotated on to the next session's exercises by then. The latest
// session of that day saved on now's date, or null.
function _lastSessionOfDay(sessions, day, now){
  const d = new Date(now).toDateString();
  let best = null;
  (Array.isArray(sessions) ? sessions : []).forEach(s => {
    if(!s || s.day !== day || !s.date || typeof s.date.toDateString !== 'function' || s.date.toDateString() !== d) return;
    if(!best || s.date >= best.date) best = s;
  });
  return best;
}
// One row of that list from a setLog entry: what was done ("3 sets · 8/8/6",
// "2 rounds") and the load ("80kg", "BW", "–"; added weight shows on a
// bodyweight move), or null when nothing was.
// A core circuit logs rounds; a clock-run entry's reps are targets, not counts.
function _doneRowText(v, circuit){
  const reps = Array.isArray(v && v.reps) ? v.reps : [];
  const n = Number(v && v.sets) || reps.length;
  if(circuit){
    const r = (v && v.circuit && Array.isArray(v.circuit.rounds)) ? v.circuit.rounds.length : n;
    return r > 0 ? { meta: r + ' round' + (r === 1 ? '' : 's'), right: '' } : null;
  }
  if(!(n > 0)) return null;
  const did = (reps.length && !v.auto) ? ' · ' + reps.join('/') + (v.timed ? 's' : '') : '';
  const w = Number(v.weight);
  return { meta: n + ' set' + (n === 1 ? '' : 's') + did, right: w > 0 ? w + 'kg' : (v.bw ? 'BW' : '–') };   // as history and the plan rows
}

// ── Timer-run sessions (EMOM, Tabata, Core/Timed, block classes) ───────────
// These run on a clock: nobody logs reps, so the saved session has no per-set
// detail (often no setLog at all). History then had nothing to show. This
// rebuilds WHAT THE WORKOUT WAS from its definition (`hiitList`, by name):
//   { format, headline, sections:[{ title, note, items:[{ name, detail }] }] }
// or null when the session is not one of these, or has real logged reps (then
// the normal per-set view is the truth). Read-only: nothing is saved.
function _planLoadText(ex){
  const w = ex && ex.weight;
  if(typeof w === 'number') return w > 0 ? w + 'kg' : (ex.bw ? 'bodyweight' : '');
  if(w && typeof w === 'object' && w.kg) return w.kg + 'kg';
  if(typeof w === 'string' && w) return w;
  return (ex && ex.bw) ? 'bodyweight' : '';
}
function _planSecsText(n){
  n = Number(n) || 0;
  if(!n) return '';
  return n % 60 === 0 ? (n / 60) + ' min' : n + 's';
}
function _sessPlanFromDef(s, hiitList, evenIfLogged){
  if(!s || s.manualActivity) return null;
  const log = (s.setLog && typeof s.setLog === 'object') ? s.setLog : {};
  if(!evenIfLogged && Object.keys(log).some(k => log[k] && Array.isArray(log[k].reps) && log[k].reps.length)) return null;
  const def = (hiitList || []).find(h => h && h.name === s.day);
  if(!def || def.amrapMinutes) return null;   // AMRAP: _sessAmrapInfo
  const item = ex => ({ name: String(ex.name || ''), detail: [String(ex.reps == null ? '' : ex.reps).trim(), _planLoadText(ex)].filter(Boolean).join(' · ') });
  const exs = Array.isArray(def.exercises) ? def.exercises.filter(e => e && e.name) : [];
  if(Array.isArray(def.blocks) && def.blocks.length){
    return { format: String(def.format || 'Class'), headline: def.blocks.length + ' blocks, each a timed circuit', sections: def.blocks.map(b => ({
      title: [b.type === 'treadmill' ? 'Treadmill' : (b.type === 'floor' ? 'Floor' : String(b.type || 'Block')), b.focus, b.duration ? b.duration + ' min' : ''].filter(Boolean).join(' · '),
      note: b.notes ? String(b.notes) : '',
      items: (b.exercises || []).filter(e => e && e.name).map(e => ({ name: String(e.name), detail: [_planSecsText(e.duration), e.speed && e.speed.kph ? e.speed.kph + ' km/h' : '', _planLoadText(e)].filter(Boolean).join(' · ') }))
    })) };
  }
  if(!exs.length) return null;
  if(def.emomMinutes){
    const per = Math.floor(def.emomMinutes / exs.length);
    return { format: 'EMOM', headline: def.emomMinutes + ' minutes, a new exercise every minute', sections: [{ title: 'Rotation' + (per ? ' · about ' + per + ' time' + (per === 1 ? '' : 's') + ' each' : ''), note: '', items: exs.map(item) }] };
  }
  if(def.format === 'Tabata'){
    const m = String(exs[0].reps || '').match(/(\d+)s\s*on[^0-9]*(\d+)s\s*off/i);
    return { format: 'Tabata', headline: (m ? m[1] + 's work, ' + m[2] + 's rest' : '20s work, 10s rest') + ' · 8 intervals a round', sections: [{ title: 'Moves, in turn', note: '', items: exs.map(e => ({ name: String(e.name), detail: _planLoadText(e) })) }] };
  }
  if(def.format === 'Core/Timed'){
    const rounds = Number(exs[0].sets) || 0;
    return { format: 'Core/Timed', headline: (rounds ? rounds + ' round' + (rounds === 1 ? '' : 's') + ' of ' : '') + exs.length + ' timed exercises', sections: [{ title: 'Each round', note: '', items: exs.map(item) }] };
  }
  return { format: String(def.format || 'Workout'), headline: '', sections: [{ title: 'Planned', note: '', items: exs.map(e => ({ name: String(e.name), detail: [(e.sets ? e.sets + ' × ' : '') + String(e.reps == null ? '' : e.reps).trim(), _planLoadText(e)].filter(Boolean).join(' · ') })) }] };
}
