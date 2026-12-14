#!/usr/bin/env python3
"""Mutation check for the module gates (34: app/sync.js, 35: app/session.js,
36: app/ai-validators.js + app/ai.js, 37: app/rules.js,
38: sw.js module serving + app/media.js + app/profile-icons.js).
Plants one bug at a time — in a module (re-bundled, so only that gate's
standalone scenarios can catch it) or in the bundle itself — and asserts the
gate FAILS for each, and PASSES on the real tree.
Usage: python3 tools/mutate_modules.py [app/sync.js|…|app/rules.js|sw.js|app/media.js|app/profile-icons.js]"""
import os, sys, shutil, tempfile, io, contextlib
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, 'tests')); sys.path.insert(0, os.path.join(ROOT, 'tools'))
import check, bundle

HTML = open(os.path.join(ROOT, 'index.html'), encoding='utf-8').read()

# (name, old, new) applied to the module file, then re-bundled
SYNC_MUTANTS = [
    ('cloud Path not cleaned', "  if (blob.userPath && typeof _sanitisePath === 'function') blob.userPath = _sanitisePath(blob.userPath);\n", ""),
    ('cloud Path history not cleaned', "  if (Array.isArray(blob.pathHistory) && typeof _sanitisePathHistory === 'function') blob.pathHistory = _sanitisePathHistory(blob.pathHistory);\n", ""),
    ('queue not scoped to the account', "raw.userId !== userId) return _emptyPending(userId);", ") return _emptyPending(userId);"),
    ('_P() ignores an account switch', "if(!_pending || _pending.userId !== uid){", "if(!_pending){"),
    ('weight dequeued even when the upsert failed', "    if(res !== null){\n      if(p.weights[name] === weight){ delete p.weights[name]; delete p.weightsAt[name]; _savePending(); }",
        "    delete p.weights[name]; _savePending();\n    if(res !== null){\n      if(p.weights[name] === weight){ delete p.weights[name]; delete p.weightsAt[name]; _savePending(); }"),
    ('weight dequeued regardless of a newer local value', "if(p.weights[name] === weight){ delete p.weights[name]; delete p.weightsAt[name]; _savePending(); }", "{ delete p.weights[name]; delete p.weightsAt[name]; _savePending(); }"),
    ('flush dequeues a delete before it is confirmed', "      if(r === null){ ok = false; continue; }\n      const i = p.deletes.indexOf(id);",
        "      const i = p.deletes.indexOf(id);"),
    ('weight upsert without on_conflict', "const res = await sbFetch('custom_weights?on_conflict=user_id,exercise_name', {\n    method: 'POST',\n    silent: !!(opts && opts.silent),\n    extraHeaders: { 'Prefer': 'resolution=merge-duplicates,return=minimal' },\n    body: JSON.stringify({\n      user_id: uid,\n      exercise_name: name,",
        "const res = await sbFetch('custom_weights', {\n    method: 'POST',\n    silent: !!(opts && opts.silent),\n    extraHeaders: { 'Prefer': 'resolution=merge-duplicates,return=minimal' },\n    body: JSON.stringify({\n      user_id: uid,\n      exercise_name: name,"),
    ('profile insert without on_conflict', "      : await sbFetch('custom_weights?on_conflict=user_id,exercise_name&select=updated_at', {", "      : await sbFetch('custom_weights?select=updated_at', {"),
    ('profile save not compare-and-swapped', "_profileRowPath(uid) + '&updated_at=eq.' + encodeURIComponent(seen) + '&select=updated_at'", "_profileRowPath(uid) + '&select=updated_at'"),
    ('failed write schedules no retry', "  _syncRetryTimer = setTimeout(() => {", "  if(false) _syncRetryTimer = setTimeout(() => {"),
    ('flush reports synced while work is left', "  if(_pendingCount() > 0){\n    setSyncStatus(_lastSyncError", "  if(false){\n    setSyncStatus(_lastSyncError"),
    ('keyset paging stops after one page', "    if(chunk.length < pageSize) return _sortSessionRows(rows);", "    return _sortSessionRows(rows);"),
    ('partial page list accepted', "    if(!Array.isArray(chunk)) return null;", "    if(!Array.isArray(chunk)) return _sortSessionRows(rows);"),
    ('merge drops local-only sessions', "    if(g) keep(s, g); else extra.push(Object.assign({}, s, { _needsUpload: true }));", "    if(g) keep(s, g);"),
    ('merge drops extras the cloud copy lacks', "    SESS_META_KEYS.forEach(f => { if(g.c[f] === undefined && s[f] !== undefined) g.c[f] = s[f]; });\n", ""),
    ('upload omits the extras', "      ...(meta ? { meta } : {})\n    })", "    })"),
    ('cloud extras not read back', "      ...(_sessMeta(r.meta) || {})\n", ""),
    ('missing meta column blocks uploads', "  if(meta && result === null && _lastSyncError === 'http' && _isMetaSchemaError(_lastSyncErrorDetail)){", "  if(false){"),
    ('queued extras not counted as pending', "+ (p.metas || []).length + (unsyncedSessions", "+ (unsyncedSessions"),
    ('queued extras lost on restart', "  if(Array.isArray(raw.metas)) out.metas = raw.metas.filter(id => typeof id === 'string' || typeof id === 'number');\n", ""),
    ('stash restored into another account', "if(!uid || !all || typeof all !== 'object' || !all[uid]) return 0;\n  const st = all[uid];",
        "if(!uid || !all || typeof all !== 'object') return 0;\n  const st = all[uid] || all[Object.keys(all)[0]]; if(!st) return 0;"),
    ('load-time call into index.html', "var _pending = null;", "var _pending = lsGet(PENDING_KEY, null);"),
    ('module renders DOM', "function _P(){", "function _P(){ if(0) document.title = '';"),
]

SESSION_MUTANTS = [
    ('state starts non-empty', "let rpeLogged={};", "let rpeLogged={0:{}};"),
    ('last time includes manual activities', "if(!s || !s.setLog || s.manualActivity) continue;", "if(!s || !s.setLog) continue;"),
    ('last time picks the oldest session', "if(!(t > bestT)) continue;", "if(t > bestT && best) continue;"),
    ('per-set weights ignored', "const w = wi > 0 ? wi : top;", "const w = top;"),
    ('delta direction inverted', "if((dw > 0 && dr >= 0) || (dw === 0 && dr > 0)) dir = 'up';", "if((dw > 0 && dr >= 0) || (dw === 0 && dr > 0)) dir = 'down';"),
    ('delta compares reps the wrong way', "const dr = Number(cur.r) - Number(prev.r);", "const dr = Number(prev.r) - Number(cur.r);"),
    ('next open set off by one', "for(let i = 0; i < (Number(sets) || 0); i++) if(!d.includes(i)) return i;", "for(let i = 1; i < (Number(sets) || 0); i++) if(!d.includes(i)) return i;"),
    ('repeat ignores this session', "  for(let j = setIdx - 1; j >= 0; j--){", "  for(let j = setIdx - 1; j >= setIdx; j--){"),
    ('editing a logged set copies the set before it', "  if(isDone && (own > 0 || (bw && own === 0))) return own;\n", ""),
    ('editing a bodyweight set picks up earlier added load', "(own > 0 || (bw && own === 0))", "(own > 0)"),
    ('open set ignores the weight logged this session', "  return c && c.w > 0 ? c.w : plannedW;", "  return plannedW;"),
    ('− / + ignored by the next set', "  if(!isDone && typeof nextW === 'number' && nextW >= 0) return nextW;\n", ""),
    ('a chosen 0 kg (bodyweight) ignored', "typeof nextW === 'number' && nextW >= 0) return nextW;", "typeof nextW === 'number' && nextW > 0) return nextW;"),
    ('weight control stays on the plan after a set', "  if(!D.length) return { mode: 'plan'", "  if(D.length < 99) return { mode: 'plan'"),
    ('weight control ignores − / +', "w: _setWeightDefault(open, false, sessReps, sessWts, plannedW, bw, nextW) };", "w: _setWeightDefault(open, false, sessReps, sessWts, plannedW, bw, null) };"),
    ('finished exercise shows the plan', "  return { mode: 'done', setIdx: -1, w: _setWeightDefault(Math.max.apply(null, D) + 1, false, sessReps, sessWts, plannedW, bw, null) };",
        "  return { mode: 'done', setIdx: -1, w: plannedW };"),
    ('next-step drops the rest time', "  if(Number(i.restSecs) > 0) t += ' after ' + i.restSecs + ' s rest';", ""),
    ('1RM formula wrong', "return weight * (1 + reps / 30);", "return weight * (1 + reps / 40);"),
    ('cooldown ignores trained volume', "const v = (weights && typeof weights[g] === 'number' && weights[g] > 0) ? weights[g] : 1;", "const v = 1;"),
    ('cooldown repeats a stretch', "if(!used.has(cand.slug)){ used.add(cand.slug); out.push(cand); taken++; }", "{ out.push(cand); taken++; }"),
    ('trained groups ignore what was logged', "if((setsDone[i]||[]).length > 0){ add(ex.name); any = true; }", "add(ex.name); any = true;"),
    ('load-time call into index.html', "let sessStartTime = null;", "let sessStartTime = getSplits('x');"),
    ('module touches the DOM', "function calc1RM(weight, reps){", "function calc1RM(weight, reps){ if(0) document.title = '';"),
    # slice 3b transitions
    ('start keeps last workout\'s timestamps', "warmupDone = {}; equipOverride = {}; setWeights = {}; setTimestamps = {};", "warmupDone = {}; equipOverride = {}; setWeights = {};"),
    ('start keeps the set count', "_pendingRPE = null; totalSets = 0; sessTimeSec = 0;", "_pendingRPE = null; sessTimeSec = 0;"),
    ('RPE wiped by callers that do not manage it', "  if(rpe === undefined) return;\n", ""),
    ('cleared RPE kept', "  else delete rpeLogged[exIdx][setIdx];", ""),
    ('re-marking a set counts it twice', "  if(isNew){ setsDone[exIdx].push(setIdx); totalSets++; }", "  setsDone[exIdx].push(setIdx); totalSets++;"),
    ('completion time overwritten', "  if(setTimestamps[exIdx][setIdx] === undefined) setTimestamps[exIdx][setIdx] = nowMs;", "  setTimestamps[exIdx][setIdx] = nowMs;"),
    ('finished workout still reported active', "  return finalized === true ? 'finished' : 'active';", "  return 'active';"),
    ('saved weight is the planned one', "      const _exW = _loggedW.length ? Math.max(..._loggedW) : _exWPlanned;", "      const _exW = _exWPlanned;"),
    ('object weight makes volume NaN', "        const w=(typeof _w==='number'&&isFinite(_w)&&_w>=0)?_w:0;", "        const w=_w;"),
    ('volume ignores the rep fallback', "        const r=rl[s]||parseInt((ex.reps||'8').split('–')[0])||8;", "        const r=rl[s]||0;"),
    ('bodyweight in top lifts', "    .filter(([, e]) => !e.bw && e.weight > 0)", "    .filter(([, e]) => e.weight > 0)"),
    ('duration rounds to zero', "  const dMin=Math.max(1,Math.round(sessTimeSec/60));", "  const dMin=Math.round(sessTimeSec/60);"),
    # Batch A: the running workout kept across a restart; exercise insert
    ('restart restores another account\'s workout', "if(!uid || s.uid !== uid) return 'account';", "if(!uid) return 'account';"),
    ('restart restores with nobody signed in', "if(!uid || s.uid !== uid) return 'account';", "if(s.uid !== uid) return 'account';"),
    ('restart restores a HIIT clock', "  if(s.sessProgKey === 'hiit') return 'clock';\n", ""),
    ('restart restores an abandoned workout', "if(!(now - s.savedAt < ACTIVE_SNAP_MAX_AGE) || s.savedAt > now + 60000) return 'age';", "if(s.savedAt > now + 60000) return 'age';"),
    ('restart trusts a snapshot from the future', "if(!(now - s.savedAt < ACTIVE_SNAP_MAX_AGE) || s.savedAt > now + 60000) return 'age';", "if(!(now - s.savedAt < ACTIVE_SNAP_MAX_AGE)) return 'age';"),
    ('restart accepts exercises without names', "\n    || !s.sessExs.every(e => e && typeof e === 'object' && typeof e.name === 'string')) return 'shape';", ") return 'shape';"),
    ('snapshot leaves out the reps', "sessDay, sessProgKey, sessExs, curIdx, setsDone, repsLogged, rpeLogged,", "sessDay, sessProgKey, sessExs, curIdx, setsDone, rpeLogged,"),
    ('snapshot leaves out the page part', "groups: x.groups || [], adhoc: !!x.adhoc,", "groups: x.groups || [], adhoc: false,"),
    ('restore leaves the current exercise out of range', "  curIdx = Math.min(Math.max(0, Math.floor(Number(s.curIdx)) || 0), sessExs.length - 1);", "  curIdx = Number(s.curIdx) || 0;"),
    ('restore keeps a stale open rep entry', "sessTimeSec = 0; _pendingRPE = null; pendingRepSetIdx = -1;", "sessTimeSec = 0;"),
    ('restore trusts a bad set count', "  totalSets = (typeof s.totalSets === 'number' && s.totalSets >= 0) ? s.totalSets : _loggedSetCount(setsDone);", "  totalSets = s.totalSets || 0;"),
    ('restore drops the page part', "groups: arr(s.groups), adhoc: !!s.adhoc,", "groups: arr(s.groups), adhoc: false,"),
    ('restore keeps a malformed log', "  setsDone = obj(s.setsDone); repsLogged = obj(s.repsLogged);", "  setsDone = obj(s.setsDone); repsLogged = s.repsLogged || {};"),
    ('insert leaves logged sets behind', "  setsDone = up(setsDone); repsLogged = up(repsLogged);", "  repsLogged = up(repsLogged);"),
    ('insert leaves clock marks behind', "setTimestamps = up(setTimestamps); autoLogged = up(autoLogged);", "setTimestamps = up(setTimestamps);"),
    ('insert shifts the exercise before it too', "out[n >= i ? n + 1 : n] = d[k];", "out[n >= i - 1 ? n + 1 : n] = d[k];"),
    ('insert leaves superset groups behind', "g.exerciseIndices = g.exerciseIndices.map(n => n >= i ? n + 1 : n);", "g.exerciseIndices = g.exerciseIndices;"),
    ('insert moves off the current exercise', "  if(curIdx >= i) curIdx++;\n", ""),
    ('insert past the end', "  const i = Math.max(0, Math.min(Math.floor(Number(at)) || 0, sessExs.length));", "  const i = Math.max(0, Math.floor(Number(at)) || 0);"),
    ('done list takes the first session of the day', "    if(!best || s.date >= best.date) best = s;", "    if(!best) best = s;"),
    ('done list ignores the day', "    if(!s || s.day !== day || !s.date", "    if(!s || !s.date"),
    ('done list ignores the date', " || s.date.toDateString() !== d) return;", ") return;"),
    ('done row drops the reps', "  const did = (reps.length && !v.auto) ? ' · ' + reps.join('/') + (v.timed ? 's' : '') : '';", "  const did = '';"),
    ('done row counts clock targets as reps', "  const did = (reps.length && !v.auto) ?", "  const did = reps.length ?"),
    ('done row loses seconds', "reps.join('/') + (v.timed ? 's' : '') : '';", "reps.join('/') : '';"),
    ('done row shows untouched exercises', "  if(!(n > 0)) return null;", ""),
    ('done row hides added weight', "right: w > 0 ? w + 'kg' : (v.bw ? 'BW' : '–') };", "right: v.bw ? 'BW' : (w > 0 ? w + 'kg' : '–') };"),
    ('done circuit counts sets not rounds', "    const r = (v && v.circuit && Array.isArray(v.circuit.rounds)) ? v.circuit.rounds.length : n;", "    const r = n;"),
    ('done circuit shows empty rounds', "    return r > 0 ? { meta:", "    return r >= 0 ? { meta:"),
]

AI_VALIDATOR_MUTANTS = [
    ('every number counts as grounded', "const bad = _aiNumbersIn(text).filter(n => !(allowed || []).some(a => Math.abs(a - n) < 1e-6));", "const bad = _aiNumbersIn(text).filter(n => false);"),
    ('thousands separator split into two numbers', ".replace(/(\\d),(\\d{3})(?!\\d)/g, '$1$2');", ";"),
    ('pain no longer detected', "return /\\b(pain\\w*|hurt\\w*|", "return /\\b(hurt\\w*|"),
    ('markup allowed in coach notes', "!/[<>{}`\\\\\\u0000-\\u001f]/.test(s);", "true;"),
    ('extra fact keys accepted', "  return k.length === keys.length && keys.every(", "  return k.length >= keys.length && keys.every("),
    ('coach tip may omit the new weight', "if((D.action === 'increase' || D.action === 'deload') && D.to !== D.from && _aiNumbersIn(out.text).indexOf(D.to) === -1) return { ok:false, reason:'missing target' };", ""),
    ('medical advice allowed', "    if(unsafe(out.text)) return { ok:false, reason:'medical' };\n    const D = f.decision;", "    const D = f.decision;"),
    ('typed set may name an unlisted exercise', "      if(ids.indexOf(s.ex) === -1) return { ok:false, reason:'exercise' };", ""),
    ('typed set may invent a unit', "      if((s.unit === 'lb' && !saidLb) || (s.unit === 'kg' && !saidKg)) return { ok:false, reason:'unit' };", ""),
    ('validators read the clock (not pure)', "function _aiNum(v, lo, hi, isInt){", "function _aiNum(v, lo, hi, isInt){ if(0) Date.now();"),
]

AI_CLIENT_MUTANTS = [
    ('no consent needed', "  if(!x.consented) return 'off';", ""),
    ('signed-out calls allowed', "  if(!x.signedIn) return 'signed_out';", ""),
    ('daily cap ignored', "  if(x.capped) return 'cap';", ""),
    ('notes sent without the notes consent', "if(task === 'coach' && facts && facts.note !== null && facts.note !== undefined && !prefs.notes){", "if(false){"),
    ('facts not checked before sending', "    if(factErr) return fallback(factErr === 'pain' ? 'pain' : 'invalid');", ""),
    ('server answer not checked', "    if(!chk.ok) return fallback('invalid', Object.assign({ out: null, check: String(chk.reason || '').slice(0, 30) }, meta));", ""),
    ('expired token not refreshed', "        if(refreshed === true) continue;", ""),
    ('timeout ignored', "      if(!res || timedOut){", "      if(!res){"),
    ('server consent-off not followed', "      if(reason === 'off') _aiAdoptServerOff();", ""),
    ('consent tie turns AI on', "  if(!l.on) return l;\n  if(!c.on) return c;", ""),
    ("store keeps another account's entries", "o.v !== 1 || o.uid !== uid) return fresh;", "o.v !== 1) return fresh;"),
    ('failure export leaks the answer text', "      events: (e.events || [])", "      out: e.out, events: (e.events || [])"),
    ("consent sync sent for another account", "  if(!q || q.uid !== _aiUid()) return;", "  if(!q) return;"),
    ('beta members not enrolled', "      Object.keys(AI_FLAG_KEYS).forEach(k => localStorage.setItem(AI_FLAG_KEYS[k], '1'));", ""),
    ('load-time call into index.html', "const AI_BETA_SURFACES = ['coach', 'nl', 'recap'];", "const AI_BETA_SURFACES = isAuthenticated() ? [] : ['coach', 'nl', 'recap'];"),
    ('module touches the DOM', "function _aiHash(str){", "function _aiHash(str){ if(0) document.title = '';"),
]

RULES_MUTANTS = [
    ('activity emoji not checked', "  if(out.activityEmoji != null && !(typeof out.activityEmoji === 'string' && /^[^\\x00-\\x7F]{1,16}$/.test(out.activityEmoji))) delete out.activityEmoji;\n", ""),
    ('activity emoji may hold markup', "/^[^\\x00-\\x7F]{1,16}$/.test(out.activityEmoji)", "/^.{1,16}$/.test(out.activityEmoji)"),
    ('activity emoji of any length', "/^[^\\x00-\\x7F]{1,16}$/.test(out.activityEmoji)", "/^[^\\x00-\\x7F]+$/.test(out.activityEmoji)"),
    ('a null activity emoji dropped', "  if(out.activityEmoji != null && !(typeof", "  if(!(typeof"),
    ('bad dates accepted', "  if(isNaN(d)) return null;\n  const num", "  const num"),
    ('negative numbers kept', "const num = (v) => (typeof v === 'number' && isFinite(v) && v >= 0) ? v : 0;", "const num = (v) => (typeof v === 'number' && isFinite(v)) ? v : 0;"),
    ('validator mutates its input', "  const out = Object.assign({}, s);\n  out.date = d;", "  const out = s;\n  out.date = d;"),
    ('RPE outside 1–10 kept', "(typeof v === 'number' && v >= 1 && v <= 10) ? v : null", "(typeof v === 'number') ? v : null"),
    ('weight repair uses the planned weight', "        const top = Math.max(...sw);", "        const top = e.weight;"),
    ('weight repair touches manual activities', "    if(!s || s.manualActivity || !s.setLog || typeof s.setLog !== 'object') return;", "    if(!s || !s.setLog || typeof s.setLog !== 'object') return;"),
    ('rank boundary off by one', "  for(let i=RANKS.length-1;i>=0;i--) if(xp>=RANKS[i].min) return RANKS[i];", "  for(let i=RANKS.length-1;i>=0;i--) if(xp>RANKS[i].min) return RANKS[i];"),
    ('rank ladder gap', "{name:'First Steps',     emoji:'👟', min:250,", "{name:'First Steps',     emoji:'👟', min:260,"),
    ('prestige rounds up', "  return Math.floor((xp - top.min) / PRESTIGE_STEP);", "  return Math.ceil((xp - top.min) / PRESTIGE_STEP);"),
    ('20-set bonus dropped', "  if(sets >= 20) xp += 25;", ""),
    ('comeback counts manual activities', "    .filter(s => !s.manualActivity)\n", ""),
    ('week key in UTC', "  dt.setHours(0,0,0,0);\n  dt.setDate(dt.getDate() - ((dt.getDay() + 6) % 7)); // back to Monday", "  dt.setUTCHours(0,0,0,0);\n  dt.setDate(dt.getDate() - ((dt.getUTCDay() + 6) % 7)); // back to Monday"),
    ('a run ignores gaps between weeks', "    if(cur && _weekKeyAfter(cur.end) === w.key){", "    if(cur){"),
    ('the next week is 7×24 hours on', "  return _weekKey(new Date(p[0], p[1] - 1, p[2] + 7));", "  return _weekKey(new Date(p[0], p[1] - 1, p[2]).getTime() + 7 * 864e5);"),
    ('a run keeps the date of its first week', "cur.len++; cur.at = w.at; }", "cur.len++; }"),
    ('a week dated by its first session', ".map(k => ({ key: k, at: byWeek[k].sort((a, b) => a - b)[need - 1] }));", ".map(k => ({ key: k, at: byWeek[k][0] }));"),
    ('weeks taken in the order logged', "  return Object.keys(byWeek).sort().filter(", "  return Object.keys(byWeek).filter("),
    ('the longest streak counts 2-session weeks', "  return _weekRuns(sessions, 3).reduce((best, r) => Math.max(best, r.len), 0);", "  return _weekRuns(sessions, 2).reduce((best, r) => Math.max(best, r.len), 0);"),
    ('the activity streak needs 3 sessions', "function getLongestActivityStreak(sessions){\n  return _weekRuns(sessions, 1)", "function getLongestActivityStreak(sessions){\n  return _weekRuns(sessions, 3)"),
    ('streak needs 2 sessions, not 3', "    if((weeks[key]||0)>=3) streak++;", "    if((weeks[key]||0)>=2) streak++;"),
    ('step up skips a plate', "    const next = steps.find(s => s > current);", "    const next = steps.find(s => s > current + 2.5);"),
    ('rep target uses the low end', "    if(!isNaN(lo) && !isNaN(hi)) return Math.round((lo + hi) / 2);", "    if(!isNaN(lo) && !isNaN(hi)) return lo;"),
    ('no gap deload', "  if(thisSession === null && weeksAway != null && weeksAway >= 4){", "  if(false){"),
    ('gap deload too gentle', "      const pct = weeksAway < 6 ? 0.15 : weeksAway < 8 ? 0.20 : 0.25;", "      const pct = 0.05;"),
    ('top of range does not add weight', "    out.rule='A_topRange'; out.action='increase'; out.suggested=stepUp;", "    out.rule='A_topRange'; out.action='increase'; out.suggested=baseline;"),
    ('rotation never returns to the original', "  return idx === 0 ? null : pool[idx - 1];", "  return pool[idx % pool.length];"),
    ('recency curve shifted', "  if(weeksAgo<=2) return 1.0;", "  if(weeksAgo<=1) return 1.0;"),
    ('critical imbalance missed', "  if(loPct<10){status='critical-low';level=3;", "  if(loPct<1){status='critical-low';level=3;"),
    ('measurement change from the wrong end', "  const first = vals[0][field], latest = vals[vals.length-1][field];", "  const first = vals[vals.length-1][field], latest = vals[0][field];"),
    ('fried muscles not demoted', "          if(s >= 0.35){ hard = true; warned.push(g); }", ""),
    ('load-time call', "const PRESTIGE_STEP = 25000;", "const PRESTIGE_STEP = calc1RM(25000, 0);"),
    ('rules read storage', "function _localYMD(d){", "function _localYMD(d){ if(0) localStorage.getItem('x');"),
]

SW_MUTANTS = [
    ('modules not precached', "SHELL.push(...MODULE_FILES);", ""),
    ('a module missing from the precache list', "'/app/media.js', '/app/profile-icons.js'", "'/app/media.js'"),
    ('cache name not bumped after the shell changed', "const CACHE_NAME = 'maxgainz-v4';", "const CACHE_NAME = 'maxgainz-v3';"),
    ('cache-first (a deploy would be hidden)', "    const res = await fetch(req);\n    if(res && res.ok){", "    const pre = await cache.match(url.pathname + url.search) || await cache.match(url.pathname); if(pre) return pre;\n    const res = await fetch(req);\n    if(res && res.ok){"),
    ('older versions kept', ".map(k => cache.delete(k)));", ".map(k => null));"),
    ('install copy deleted with old versions', "u.search !== url.search && u.search !== '';", "u.search !== url.search;"),
    ('no offline fallback', "    const hit = await cache.match(url.pathname + url.search) || await cache.match(url.pathname);\n    return hit || new Response('', { status: 504", "    return new Response('', { status: 504"),
    ('server errors cached', "    if(res && res.ok){\n      const copy = res.clone();", "    if(res){\n      const copy = res.clone();"),
    ('other origins intercepted', "if (url.origin === self.location.origin && url.pathname.startsWith('/app/') && url.pathname.endsWith('.js')", "if (url.pathname.startsWith('/app/')"),
    ('capability answer empty', "e.ports[0].postMessage({ modules: MODULE_FILES.slice(), cache: CACHE_NAME });", "e.ports[0].postMessage({ modules: [] });"),
]
MEDIA_MUTANTS = [
    ('load-time call in a data module', "const EX_GIF_MAP = {", "const EX_GIF_X = getSplits();\nconst EX_GIF_MAP = {"),
]
ICON_MUTANTS = [
    ('code in a data-only module', "const PROFILE_ICONS = [", "function _iconX(){ return 1; }\nconst PROFILE_ICONS = ["),
]

def _html_mutants(m, html):
    end = bundle.end(m)
    if m == 'app/sync.js':
        return [('region edited by hand (drift)', html.replace('var _syncBackoff = 0;', 'var _syncBackoff = 1;', 1)),
                ('function re-declared in index.html', html.replace(end, end + '\nfunction flushPending(){ return Promise.resolve(true); }', 1)),
                ('var re-declared in index.html', html.replace(end, end + "\nvar PENDING_KEY = 'maxgainz_pending_v2';", 1))]
    if m == 'app/ai-validators.js':
        return [('region edited by hand (drift)', html.replace('function _aiNum(v, lo, hi, isInt){', 'function _aiNum(v, lo, hi, isInt){ ', 1)),
                ('validator re-declared in index.html', html.replace(end, end + '\nfunction _aiGrounded(){ return { ok:true, bad:[] }; }', 1))]
    if m == 'app/ai.js':
        return [('region edited by hand (drift)', html.replace('const AI_CLIENT_DAILY_CALLS = 30;', 'const AI_CLIENT_DAILY_CALLS = 300;', 1)),
                ('function re-declared in index.html', html.replace(end, end + '\nasync function _aiCall(){ return { ok:true }; }', 1)),
                ('const re-declared in index.html', html.replace(end, end + "\nconst AI_PREFS_KEY = 'x';", 1))]
    if m == 'sw.js':
        return [('page loads a module file before step B', html.replace('\n<script>\n', '\n<script src="app/media.js"></script>\n<script>\n', 1))]
    if m == 'app/media.js':
        # loaded as a file (step B): no region; the page reads the maps only through _media(),
        # and with the file not loaded nothing in the offline cache is deleted, downloaded or removed
        return [('const re-declared in index.html', html.replace('\n<script>\n', '\n<script>\nconst EX_VIDEO_MAP = {};\n', 1)),
                ('inlined again as well as loaded as a file', html.replace('\n<script>\n', '\n<script>\n' + bundle.begin(m) + '\n' + end + '\n', 1)),
                ('loaded without the build version', html.replace("'app/media.js?v=' + encodeURIComponent(APP_VERSION)", "'app/media.js'", 1)),
                ('a map read directly', html.replace("const row = _media().files[id] || null;", "const row = EX_MEDIA_FILES[id] || null;", 1)),
                ('stale check runs without the manifest', html.replace("  if(!_mediaReady()) return [];\n", "", 1)),
                ('cache read/sweep runs without the manifest', html.replace("  if(!(await _loadMedia())) { _offlineCached = null; return null; }\n", "", 1)),
                ('remove runs without the manifest', html.replace("  if(!(await _loadMedia())){ _offlineLastMsg", "  if(false){ _offlineLastMsg", 1)),
                ('download runs without the manifest', html.replace("  if(!_mediaReady()){\n    _loadMedia().then", "  if(false){\n    _loadMedia().then", 1)),
                ('failed load cannot be retried', html.replace("el.onerror = () => { _mediaLoad = null; el.remove(); res(false); };", "el.onerror = () => { res(false); };", 1)),
                ('not loaded at startup', html.replace("  _loadMedia();   // app/media.js", "  // app/media.js", 1))]
    if m == 'app/profile-icons.js':
        # loaded as a file (step B): no region, so re-declare or inline it at the top of the script
        return [('const re-declared in index.html', html.replace('\n<script>\n', '\n<script>\nconst PROFILE_ICONS = [];\n', 1)),
                ('inlined again as well as loaded as a file', html.replace('\n<script>\n', '\n<script>\n' + bundle.begin(m) + '\n' + end + '\n', 1)),
                ('loaded without the build version', html.replace("'app/profile-icons.js?v=' + encodeURIComponent(APP_VERSION)", "'app/profile-icons.js'", 1))]
    if m == 'app/rules.js':
        return [('region edited by hand (drift)', html.replace('const COMEBACK_XP = 100;', 'const COMEBACK_XP = 1000;', 1)),
                ('function re-declared in index.html', html.replace(end, end + '\nfunction getRank(xp){ return RANKS[0]; }', 1)),
                ('const re-declared in index.html', html.replace(end, end + '\nconst RANK_TIERS = [];', 1))]
    return [('region edited by hand (drift)', html.replace('let _pendingRPE=null;', 'let _pendingRPE=0;', 1)),
            ('function re-declared in index.html', html.replace(end, end + '\nfunction calc1RM(w, r){ return w; }', 1)),
            ('var re-declared in index.html', html.replace(end, end + '\nvar _activeSessionOwner = null;', 1))]

GATES = {'app/sync.js': ('gate_sync_module', SYNC_MUTANTS), 'app/session.js': ('gate_session_module', SESSION_MUTANTS),
         'app/ai-validators.js': ('gate_ai_module', AI_VALIDATOR_MUTANTS), 'app/ai.js': ('gate_ai_module', AI_CLIENT_MUTANTS),
         'app/rules.js': ('gate_rules_module', RULES_MUTANTS),
         'sw.js': ('gate_module_files', SW_MUTANTS), 'app/media.js': ('gate_module_files', MEDIA_MUTANTS),
         'app/profile-icons.js': ('gate_module_files', ICON_MUTANTS)}

def run(gate, html, root):
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf): ok = getattr(check, gate)(html, check.inline_script(html), root)
    return ok, buf.getvalue()

def tree(m, src):
    """A temp root with every module, the bundler and core.mjs; `m` replaced by
    `src` and re-bundled into any extra target (core.mjs for the validators)."""
    d = tempfile.mkdtemp()
    shutil.copytree(os.path.join(ROOT, 'app'), os.path.join(d, 'app'))
    os.makedirs(os.path.join(d, 'tools'))
    shutil.copy(os.path.join(ROOT, 'tools/bundle.py'), os.path.join(d, 'tools/bundle.py'))
    os.makedirs(os.path.join(d, 'netlify/functions/ai'))
    shutil.copy(os.path.join(ROOT, 'netlify/functions/ai/core.mjs'), os.path.join(d, 'netlify/functions/ai/core.mjs'))
    for f in ('sw.js', 'netlify.toml'):
        shutil.copy(os.path.join(ROOT, f), os.path.join(d, f))
    open(os.path.join(d, m), 'w', encoding='utf-8').write(src)
    for other in bundle.ALSO_INTO.get(m, []):
        op = os.path.join(d, other)
        txt = open(op, encoding='utf-8').read()
        open(op, 'w', encoding='utf-8').write(bundle.region_re(m).sub(lambda _: bundle.begin(m) + '\n' + src + bundle.end(m), txt, count=1))
    return d

def check_module(m):
    gate, mutants = GATES[m]
    src0 = open(os.path.join(ROOT, m), encoding='utf-8').read()
    bad = 0
    ok, out = run(gate, HTML, ROOT)
    print(f'{m}: ' + ('✓' if ok else '✗') + ' real tree passes'); bad += not ok
    if not ok: print(out)
    for name, old, new in mutants:
        if src0.count(old) != 1: print(f'  ✗ {name}: anchor not found exactly once'); bad += 1; continue
        src = src0.replace(old, new)
        html = bundle.region_re(m).sub(lambda _: bundle.begin(m) + '\n' + src + bundle.end(m), HTML, count=1) if m in bundle.MODULES else HTML
        d = tree(m, src)
        try: ok, out = run(gate, html, d)
        finally: shutil.rmtree(d)
        print(('  ✓ caught' if not ok else '  ✗ MISSED') + ': ' + name); bad += ok
    if m == 'sw.js':
        d = tree(m, src0)
        try:
            tp = os.path.join(d, 'netlify.toml')
            txt = open(tp, encoding='utf-8').read()
            open(tp, 'w', encoding='utf-8').write(txt.replace('for = "/app/*"', 'for = "/apps/*"'))
            ok, out = run(gate, HTML, d)
        finally: shutil.rmtree(d)
        print(('  ✓ caught' if not ok else '  ✗ MISSED') + ': /app/* served without no-cache'); bad += ok
    if m == 'app/ai-validators.js':
        d = tree(m, src0)
        try:
            cp = os.path.join(d, 'netlify/functions/ai/core.mjs')
            txt = open(cp, encoding='utf-8').read()
            open(cp, 'w', encoding='utf-8').write(txt.replace("reason:'missing target'", "reason:'missing'", 1))
            ok, out = run(gate, HTML, d)
        finally: shutil.rmtree(d)
        print(('  ✓ caught' if not ok else '  ✗ MISSED') + ': server copy (core.mjs) edited by hand'); bad += ok
    for name, html in _html_mutants(m, HTML):
        if html == HTML: print(f'  ✗ {name}: anchor not found'); bad += 1; continue
        ok, out = run(gate, html, ROOT)
        print(('  ✓ caught' if not ok else '  ✗ MISSED') + ': ' + name); bad += ok
    return bad

def main():
    mods = [a for a in sys.argv[1:] if a in GATES] or list(GATES)
    bad = sum(check_module(m) for m in mods)
    print('ALL MUTANTS CAUGHT' if not bad else f'{bad} problem(s)')
    return 1 if bad else 0

if __name__ == '__main__':
    sys.exit(main())
