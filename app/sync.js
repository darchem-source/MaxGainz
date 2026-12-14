// app/sync.js — Max Gainz pending-sync queue and sync engine.
// Priority 7, slice 2. Moved verbatim from index.html (no behaviour change).
//
// Edit THIS file, then run `python3 tools/bundle.py`: it is copied into a
// marked region at the top of index.html's script, directly after
// app/rollout.js (the app still ships as one file). Gate 34 fails if the copy
// drifts, and loads this file ON ITS OWN in jsc with stubs to test it.
//
// Classic script: top-level declarations are shared globals, exactly as
// before. Load time only runs the `var` initialisers below (literals,
// new Set(), Promise.resolve()); nothing here touches the DOM or shows a toast.
// UI that reads this state (status line, Retry, sign-out dialogs, save toasts)
// stays in index.html.
//
// RUN-TIME dependencies on index.html (called when a function runs, never at
// load time — the standalone test stubs each one):
//   network / auth   sbFetch, isAuthenticated, getCurrentUserId
//   storage          lsGet, lsSet, lsGetRaw, lsSetRaw, saveLocalCache, STORAGE_KEY
//   status           setSyncStatus (publishes on the bus; the UI subscribes)
//   session data     completedSessions, _validateSession, _normalizeSessionWeights
//                    (the last two are in app/rules.js since slice 5; still stubbed in gate 34)
//   profile state    userProfile, userPreferences, todayProg, userPath, pathHistory,
//                    bodyWeightLog, measurementsLog, dailyNotes, sessionFeel, pbLifts,
//                    customWorkouts, customWeights, HIIT, applyCustomWeights,
//                    _dashWeightsOk (assigned by cloudLoadAll)
//   AI prefs         AI_PREFS_KEY, _aiPrefsNormalize, _aiPrefsMerge
//   optional (typeof-guarded): scheduleDashboardSummary, customHIITs,
//                    _sanitiseCustomWorkouts, _sanitiseCustomHIITs,
//                    _sanitisePBLifts, _renderAiSettings
// Browser APIs: localStorage, navigator.onLine, setTimeout, crypto (optional),
// console. State this file owns but index.html also writes: _lastSyncError /
// _lastSyncErrorDetail (set by sbFetch), _pending / LAST_SYNC_KEY /
// HYDRATED_KEY / PROFILE_SEEN_KEY / PROFILE_CLOCK_KEY / PHOTO_OUT_KEY / STASH_KEY (reset by authLogout).

// ── PENDING SYNC QUEUE ──
// Local-first: every write lands on this device first. Anything that has not
// been CONFIRMED by the cloud is tracked here so the UI never claims "synced"
// for data that only exists locally, and so failed writes are retried
// (online / app resume / backoff timer / manual Retry) instead of silently lost.
//   profile      — the __profile__ blob has local changes the cloud hasn't confirmed
//   weights      — exercise_name → weight awaiting a confirmed upsert
//   weightsAt    — exercise_name → when that weight was changed (the latest change wins)
//   deletes      — cloud session ids whose DELETE hasn't been confirmed
//   deletedKeys  — sessions deleted locally before they had a cloud_id (_sessDelEntry)
//   metas        — cloud session ids whose extras (meta) the cloud row still lacks
// Sessions themselves need no entry: a session without cloud_id IS pending.
// Persisted per account (stamped userId; a different account ignores it) and
// wiped by authLogout(). `var` + lazy init: safe if touched during early boot.
var PENDING_KEY = 'maxgainz_pending_v1';
var LAST_SYNC_KEY = 'maxgainz_last_synced';
var HYDRATED_KEY = 'maxgainz_hydrated_uid';
var PROFILE_SEEN_KEY = 'maxgainz_profile_seen_at'; // updated_at of the cloud profile blob this device last applied/wrote
var PROFILE_CLOCK_KEY = 'maxgainz_profile_clock_v1'; // when each part of the profile last changed on this device (_stampProfileChanges)
var PHOTO_OUT_KEY = 'maxgainz_photo_out_v1';         // account whose photo a full device left out of its saved copy (saveLocalCache)
var _pending = null;
var _lastSyncError = null;      // 'auth' | 'timeout' | 'network' | 'http' | null (set by sbFetch)
var _lastSyncErrorDetail = null; // { status, text } of the last HTTP error (set by sbFetch)
// Idempotent session inserts: every session carries a client-generated id and is
// UPSERTed on (user_id, client_id), so a retry after a lost response can never
// create a second row. Needs supabase/sessions_client_id.sql; until that has run,
// the first upsert fails with a schema error, this flips to false for the page,
// and uploads fall back to plain inserts (deduped by the reload+merge path).
var _sessClientIdSupported = null; // null = unknown, true = confirmed, false = column/constraint missing
// Session extras (SESS_META_KEYS) travel in sessions.meta (supabase/sessions_meta.sql).
// Until that column exists, an upload carrying extras gets a schema error: this flips
// to false for the page, uploads go without them, and the extras stay on the device.
var _sessMetaSupported = null;     // null = unknown, true = confirmed, false = column missing
var _syncInFlight = null;       // promise of the running flushPending(), if any
var _syncRetryTimer = null;
var _syncBackoff = 0;
var _cloudLoadInFlight = false;
var _cloudLoadedThisPage = false; // sessions are only re-uploaded after a load has merged (dedupes lost-response uploads)
var _sessUploading = new Map();   // client_id → session, for each session with a POST in flight
var _cloudDupIds = {};            // cloud_id → every row id of that session seen on the last load (older builds' duplicates)
var _profileRev = 0, _profileQueued = null, _profileChain = Promise.resolve();

function _newClientId(){
  try { if(typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID(); } catch(e){}
  let h = '';
  for(let i = 0; i < 32; i++) h += Math.floor(Math.random() * 16).toString(16);
  return h.slice(0,8) + '-' + h.slice(8,12) + '-4' + h.slice(13,16) + '-a' + h.slice(17,20) + '-' + h.slice(20,32);
}
// Pure: does this PostgREST error mean "sessions.client_id / its unique constraint isn't there yet"?
function _isClientIdSchemaError(detail){
  if(!detail || !detail.text) return false;
  const t = String(detail.text);
  return /client_id/i.test(t) || /PGRST204|42703|42P10/.test(t) || /no unique or exclusion constraint/i.test(t);
}
// Session extras the cloud keeps in sessions.meta. Before that column existed they
// lived only on the device that logged the session, and were lost there as well on
// the next cloud load (the cloud copy replaced the local one).
//   adhoc        true for an add-on workout (it does not count as a Path day)
//   progKey      the programme it belonged to (rotation cycles are counted per programme)
//   equipTier    equipment tier of a HIIT series session
//   notes        the note typed on a logged activity
//   progressions weight changes applied after the workout (shown in its details)
var SESS_META_KEYS = ['adhoc', 'progKey', 'equipTier', 'notes', 'progressions'];
// Pure: the validated extras of a session, or of a cloud row's meta (untrusted
// input), as a fresh object — or null when there are none.
function _sessMeta(s){
  if(!s || typeof s !== 'object' || Array.isArray(s)) return null;
  const out = {};
  if(s.adhoc === true) out.adhoc = true;
  if(typeof s.progKey === 'string' && /^[A-Za-z0-9:_-]{1,60}$/.test(s.progKey)) out.progKey = s.progKey;
  if(typeof s.equipTier === 'string' && /^[A-Za-z0-9_-]{1,20}$/.test(s.equipTier)) out.equipTier = s.equipTier;
  if(typeof s.notes === 'string' && s.notes.trim()) out.notes = s.notes.slice(0, 1000);
  if(Array.isArray(s.progressions)){
    const num = v => (typeof v === 'number' && isFinite(v)) ? v : null;
    const pr = s.progressions.filter(p => p && typeof p === 'object' && typeof p.name === 'string' && p.name).slice(0, 40).map(p => {
      const o = { name: p.name.slice(0, 120), current: num(p.current), suggested: num(p.suggested) };
      if(typeof p.action === 'string' && /^[a-z_-]{1,20}$/.test(p.action)) o.action = p.action;
      return o;
    });
    if(pr.length) out.progressions = pr;
  }
  return Object.keys(out).length ? out : null;
}
// Pure: does this PostgREST error mean "sessions.meta isn't there yet"?
function _isMetaSchemaError(detail){
  if(!detail || !detail.text) return false;
  const t = String(detail.text);
  return /\bmeta\b/.test(t) && /PGRST204|42703|column/i.test(t);
}
// A session already in the cloud holds extras its row lacks (progressions applied
// after the upload, or extras logged before sessions.meta existed): queue a PATCH.
function _queueSessionMeta(s){
  if(!s || !s.cloud_id || _sessMetaSupported === false || !_sessMeta(s)) return false;
  const p = _P();
  if(!p.userId) return false;
  if(!p.metas.includes(s.cloud_id)){ p.metas.push(s.cloud_id); _savePending(); }
  return true;
}
// Pure: content fingerprint — two rows are duplicates only if key AND this match
// (backdated activities on the same day share a key but are different sessions).
function _sessFingerprint(s){
  return [Math.round((s && s.durationMin) || 0), Math.round((s && s.volume) || 0), (s && s.exercises) || 0,
    (s && s.activityType) || '', (s && s.intensity) || '', (s && s.manualActivity) ? 1 : 0].join('|');
}
// Pure: the cloud's session rows, one group per session. Older builds could
// insert one session twice: rows with the same key and content are one session
// unless both carry a client_id (every upload has its own). `ids` = all its rows.
function _cloudSessionGroups(cloudArr){
  const groups = [], byKey = new Map();
  (Array.isArray(cloudArr) ? cloudArr : []).forEach(c => {
    if(!c) return;
    const k = _sessionKey(c), fp = _sessFingerprint(c), list = byKey.get(k) || [];
    let g = list.find(x => x.fp === fp && !(c.client_id && x.cid));
    if(!g){ g = { c, fp, cid: null, ids: [] }; list.push(g); byKey.set(k, list); groups.push(g); }
    if(c.client_id && !g.cid) g.cid = c.client_id;
    if(c.cloud_id != null) g.ids.push(c.cloud_id);
  });
  return groups;
}
// Pure: are a and b copies of the same session? By client_id when both have
// one, else by cloud_id when both have one, else by time, name and content.
function _sameSession(a, b){
  if(!a || !b) return false;
  if(a.client_id && b.client_id) return a.client_id === b.client_id;
  if(a.cloud_id != null && b.cloud_id != null) return String(a.cloud_id) === String(b.cloud_id);
  return _sessionKey(a) === _sessionKey(b) && _sessFingerprint(a) === _sessFingerprint(b);
}
// Pure: the pending-delete entry for a session deleted before it had a
// cloud_id: its client_id, plus time, name and content for a row that a plain
// insert left without one. Entries from older versions are a bare _sessionKey.
function _sessDelEntry(s){
  return 'j:' + JSON.stringify({ c: (s && s.client_id) || null, k: _sessionKey(s), f: _sessFingerprint(s) });
}
// Pure: does pending-delete entry `e` name session `c` (a cloud row or a local copy)?
function _delEntryMatches(e, c){
  if(typeof e !== 'string' || !c) return false;
  if(e.slice(0, 2) !== 'j:') return e === _sessionKey(c);
  let d = null;
  try { d = JSON.parse(e.slice(2)); } catch(x){ return false; }
  if(!d || typeof d !== 'object') return false;
  if(c.client_id) return !!d.c && d.c === c.client_id;
  return d.k === _sessionKey(c) && d.f === _sessFingerprint(c);
}
// Is an upload in flight for the session that pending-delete entry `e` names?
function _delEntryInFlight(e){
  for(const u of _sessUploading.values()) if(_delEntryMatches(e, u)) return true;
  return false;
}
// Pure: a reference to one session that stays valid while the list changes (a
// background load re-sorts it and swaps in copies): client_id, cloud_id and
// time + name + content. Buttons carry this, never an array index.
function _sessRef(s){
  if(!s) return '';
  return [s.client_id || '', s.cloud_id != null ? String(s.cloud_id) : '', _sessionKey(s) + '#' + _sessFingerprint(s)]
    .map(encodeURIComponent).join('|');
}
// Pure: where the session `ref` names is in `list` now, or -1.
function _sessIndexByRef(list, ref){
  if(!Array.isArray(list) || typeof ref !== 'string') return -1;
  const parts = ref.split('|');
  if(parts.length !== 3) return -1;
  let c, i, k;
  try { [c, i, k] = parts.map(decodeURIComponent); } catch(e){ return -1; }
  let at = c ? list.findIndex(s => s && s.client_id === c) : -1;
  if(at < 0 && i) at = list.findIndex(s => s && s.cloud_id != null && String(s.cloud_id) === i);
  // Time + name + content only for a copy that names no other session.
  if(at < 0 && k) at = list.findIndex(s => s && !(c && s.client_id && s.client_id !== c)
    && !(i && s.cloud_id != null && String(s.cloud_id) !== i) && _sessionKey(s) + '#' + _sessFingerprint(s) === k);
  return at;
}
function _emptyPending(userId){
  return { userId: userId || null, profile: false, weights: {}, weightsAt: {}, deletes: [], deletedKeys: [], metas: [] };
}
// Pure: normalise a stored pending record for `userId`; anything else → empty.
function _normalisePending(raw, userId){
  if(!userId || !raw || typeof raw !== 'object' || raw.userId !== userId) return _emptyPending(userId);
  const out = _emptyPending(userId);
  out.profile = raw.profile === true;
  if(raw.weights && typeof raw.weights === 'object' && !Array.isArray(raw.weights)){
    Object.keys(raw.weights).forEach(k => {
      const w = raw.weights[k];
      if(typeof k === 'string' && !k.startsWith('__') && typeof w === 'number' && isFinite(w)) out.weights[k] = w;
    });
    // A queued weight without a time (queued by an older version) keeps winning, as it did.
    const at = (raw.weightsAt && typeof raw.weightsAt === 'object') ? raw.weightsAt : {};
    Object.keys(out.weights).forEach(k => { if(_has(at, k) && typeof at[k] === 'number' && isFinite(at[k])) out.weightsAt[k] = at[k]; });
  }
  if(Array.isArray(raw.deletes)) out.deletes = raw.deletes.filter(id => typeof id === 'string' || typeof id === 'number');
  if(Array.isArray(raw.deletedKeys)) out.deletedKeys = raw.deletedKeys.filter(k => typeof k === 'string');
  if(Array.isArray(raw.metas)) out.metas = raw.metas.filter(id => typeof id === 'string' || typeof id === 'number');
  return out;
}
function _P(){
  const uid = (typeof getCurrentUserId === 'function') ? getCurrentUserId() : null;
  if(!_pending || _pending.userId !== uid){
    _pending = _normalisePending(uid ? lsGet(PENDING_KEY, null) : null, uid);
  }
  return _pending;
}
function _savePending(){
  const p = _P();
  if(!p.userId) return;
  lsSet(PENDING_KEY, p);
}
function _unsyncedSessionCount(){
  try {
    if(typeof isAuthenticated !== 'function' || !isAuthenticated()) return 0;
    return completedSessions.filter(s => s && !s.cloud_id).length;
  } catch(e){ return 0; }
}
// Pure counter over a pending record (+ number of sessions lacking a cloud_id).
function _countPending(p, unsyncedSessions){
  if(!p) return unsyncedSessions || 0;
  return (p.profile ? 1 : 0) + Object.keys(p.weights || {}).length + (p.deletes || []).length
    + (p.deletedKeys || []).length + (p.metas || []).length + (unsyncedSessions || 0);
}
function _pendingCount(){ return _countPending(_P(), _unsyncedSessionCount()); }

function _isHydrated(){
  const uid = getCurrentUserId();
  return !!uid && lsGetRaw(HYDRATED_KEY) === uid;
}
function _setProfileSeen(at){
  const uid = getCurrentUserId();
  if(uid && at) lsSet(PROFILE_SEEN_KEY, { userId: uid, at: String(at) });
}
function _clearProfileSeen(){ if(getCurrentUserId()) localStorage.removeItem(PROFILE_SEEN_KEY); }
function _profileSeenAt(){
  const v = lsGet(PROFILE_SEEN_KEY, null);
  return (v && v.userId === getCurrentUserId() && v.at) ? v.at : null;
}
// ── Profile merge: per unit, the latest change wins ──
// The profile blob (one __profile__ row, shared by every device) is split into
// UNITS: each profile field and preference, each entry of the dated logs, notes,
// check-ins, custom workouts and path history, and the remaining whole values.
// Every unit carries the time it last changed, so a merge keeps, unit by unit,
// whichever side changed it last: an offline edit of an existing entry survives
// a newer write from another device, and a deleted entry keeps its deletion
// time (a tombstone) so a stale copy cannot bring it back. Uploads are compare-
// and-swap on the row's updated_at (cloudSaveProfile): a write that would replace
// a copy this device has not merged is refused by the server, merged, retried.
var PROFILE_LIST_IDS = { customWorkouts: 'name', customHIITs: 'name', pathHistory: 'id', bodyWeightLog: 'date', measurementsLog: 'date' };
var PROFILE_MAPS = { dailyNotes: 1, sessionFeel: 1 };
var PROFILE_OBJECTS = { userProfile: 1, prefs: 1 };
var PROFILE_CARRY = { bodyWeightLog: 1, measurementsLog: 1, customWorkouts: 1, customHIITs: 1, dailyNotes: 1, sessionFeel: 1 };
var PROFILE_TOMBSTONE_DAYS = 180;

function _has(o, k){ return !!o && Object.prototype.hasOwnProperty.call(o, k); }
function _isPlainObj(v){ return !!v && typeof v === 'object' && !Array.isArray(v); }
function _isSafeKey(k){ return typeof k === 'string' && k !== '__proto__' && k !== 'constructor' && k !== 'prototype'; }
// Pure: JSON with object keys sorted, so equal values always give equal text.
function _stableJson(v){
  if(v && typeof v.toJSON === 'function') v = v.toJSON();
  if(Array.isArray(v)) return '[' + v.map(_stableJson).join(',') + ']';
  if(v && typeof v === 'object') return '{' + Object.keys(v).filter(k => v[k] !== undefined && typeof v[k] !== 'function').sort()
    .map(k => JSON.stringify(k) + ':' + _stableJson(v[k])).join(',') + '}';
  const s = JSON.stringify(v);
  return s === undefined ? 'null' : s;
}
// Pure: a short fingerprint of a unit's value. A theme-drawn profile icon (an SVG
// the app redraws in each theme's colours) counts as one value: a theme change
// on one device is not a profile change to sync.
function _unitHash(key, v){
  const s = (key === 'userProfile.photoData' && typeof v === 'string' && v.indexOf('data:image/svg+xml,') === 0) ? 'svg-icon' : _stableJson(v);
  let h = 0x811c9dc5;
  for(let i = 0; i < s.length; i++){ h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(36) + ':' + s.length.toString(36);
}
function _unitField(k){ const i = k.search(/[.#]/); return i < 0 ? k : k.slice(0, i); }
// Pure: a profile blob as an ordered map of units:
//   userProfile.<field>, prefs.<name>       one per field / preference
//   <list>#<id>, <list>#<id>~n              one per entry (id = its name, id or date; ~n = n-th repeat)
//   dailyNotes#<date>, sessionFeel#<key>    one per entry
//   todayProg, userPath, onboarded, pbLifts  whole values (and any field added later)
function _profileUnits(blob){
  const out = {};
  if(!_isPlainObj(blob)) return out;
  Object.keys(blob).forEach(f => {
    const v = blob[f];
    if(f === '_clock' || !_isSafeKey(f) || v === undefined) return;
    if(_has(PROFILE_OBJECTS, f) || _has(PROFILE_MAPS, f)){
      if(!_isPlainObj(v)) return;
      const sep = _has(PROFILE_OBJECTS, f) ? '.' : '#';
      Object.keys(v).forEach(k => { if(_isSafeKey(k) && v[k] !== undefined) out[f + sep + k] = v[k]; });
    } else if(_has(PROFILE_LIST_IDS, f)){
      if(!Array.isArray(v)) return;
      const seen = Object.create(null);
      v.forEach(e => {
        const raw = (e && typeof e === 'object') ? e[PROFILE_LIST_IDS[f]] : undefined;
        const id = (typeof raw === 'string' || typeof raw === 'number') ? String(raw).replace(/~/g, '~~') : '~?';
        const n = seen[id] = (seen[id] || 0) + 1;
        out[f + '#' + id + (n > 1 ? '~' + (n - 1) : '')] = e;
      });
    } else out[f] = v;
  });
  return out;
}
// Pure: the blob back from its units. Every collection is present (empty when it
// has no units); the dated logs are sorted by date, path history newest first.
function _profileFromUnits(units){
  const out = { userProfile: {}, prefs: {} };
  Object.keys(PROFILE_LIST_IDS).forEach(f => { out[f] = []; });
  Object.keys(PROFILE_MAPS).forEach(f => { out[f] = {}; });
  Object.keys(units || {}).forEach(k => {
    const f = _unitField(k), sep = k.charAt(f.length), rest = k.slice(f.length + 1), v = units[k];
    if((sep === '.' && _has(PROFILE_OBJECTS, f)) || (sep === '#' && _has(PROFILE_MAPS, f))){ if(_isSafeKey(rest)) out[f][rest] = v; }
    else if(sep === '#' && _has(PROFILE_LIST_IDS, f)) out[f].push(v);
    else if(_isSafeKey(k)) out[k] = v;
  });
  const byDate = (a, b) => String((a && a.date) || '').localeCompare(String((b && b.date) || ''));
  out.bodyWeightLog.sort(byDate);
  out.measurementsLog.sort(byDate);
  out.pathHistory.sort((a, b) => String((b && b.completedDate) || '').localeCompare(String((a && a.completedDate) || '')));
  return out;
}
// Pure: a time read from a clock (untrusted), as ms within [0, now + 1 day].
function _clockMs(v, now){ return (typeof v === 'number' && isFinite(v)) ? Math.min(Math.max(v, 0), now + 86400000) : 0; }
// Pure: the change times of a cloud blob's units. This version writes
// _clock = { d, t } into the blob: t holds the units (and deleted units) whose
// time is not d. A blob from an older version has none: its units all date from
// the row's updated_at. `absent` is the time for a unit it lacks and has no
// deletion time for (see _mergeCloudProfileRow).
function _profileClockFromBlob(blob, rowMs, absent, now){
  const c = blob && blob._clock, t = {};
  if(!_isPlainObj(c)) return { d: rowMs, t, a: absent };
  if(_isPlainObj(c.t)) Object.keys(c.t).forEach(k => { if(_isSafeKey(k) && typeof c.t[k] === 'number') t[k] = _clockMs(c.t[k], now); });
  return { d: _clockMs(c.d, now), t, a: absent };
}
// Pure: merge this device's units with the cloud's. Per unit the later change
// wins; a tie keeps this device's copy (unless neither side has a time for it).
// A side's time for a unit it does not hold is when it deleted it (−∞: no
// record). Never undone: onboarding, a path's celebration; path history is
// never deleted by absence; AI consent merges by its own rule (_aiPrefsMerge).
// Returns the merged units (the cloud's order, then this device's additions),
// every unit's time (deleted units keep theirs) and how many units the cloud's
// copy lacks or holds differently.
function _mergeProfileUnits(local, lc, cloud, cc){
  const tOf = (c, k, held) => _has(c.t, k) ? c.t[k] : (held ? c.d : c.a);
  const keys = [], seen = new Set();
  [cloud, local, cc.t, lc.t].forEach(o => Object.keys(o).forEach(k => { if(!seen.has(k)){ seen.add(k); keys.push(k); } }));
  const units = {}, clock = {};
  let fromLocal = 0;
  keys.forEach(k => {
    const hl = _has(local, k), hc = _has(cloud, k), f = _unitField(k);
    const lt = (f === 'pathHistory' && !hl) ? -Infinity : tOf(lc, k, hl);
    const ct = (f === 'pathHistory' && !hc) ? -Infinity : tOf(cc, k, hc);
    const mine = lt > ct || (lt === ct && lt !== -Infinity);
    let has = mine ? hl : hc, v = mine ? local[k] : cloud[k];
    if(k === 'onboarded' && ((hl && local[k]) || (hc && cloud[k]))){ has = true; v = true; }
    else if(k === 'prefs.ai' && hl && hc) v = _aiPrefsMerge(local[k], cloud[k]);
    else if(f === 'pathHistory' && hl && hc && ((local[k] && local[k].celebrated) || (cloud[k] && cloud[k].celebrated)) && !(v && v.celebrated)) v = Object.assign({}, v, { celebrated: true });
    const t = Math.max(lt, ct);
    if(t > -Infinity) clock[k] = t;
    if(has) units[k] = v;
    if(has ? !(hc && _unitHash(k, v) === _unitHash(k, cloud[k])) : hc) fromLocal++;
  });
  return { units, clock, fromLocal };
}
// This device's record of its unit times, per account:
//   h     unit → fingerprint of the value it holds (a change is a new fingerprint)
//   d, t  times as in _clock (t: units not at d, and deleted units)
//   c     units dated ≤ c are known to be in the cloud: if the cloud copy lacks
//         one, it was deleted there (a later unit was not uploaded yet)
//   m     the latest time seen: a change is dated after it, even when this
//         device's clock is behind the others
//   a     first run only: when a unit it lacks was deleted (see _stampProfileChanges)
function _profileClockLoad(){
  const uid = getCurrentUserId();
  const r = uid ? lsGet(PROFILE_CLOCK_KEY, null) : null;
  if(!r || r.userId !== uid || !_isPlainObj(r.h) || !_isPlainObj(r.t)) return null;
  const n = v => (typeof v === 'number' && isFinite(v)) ? v : -Infinity;
  return { userId: uid, h: r.h, t: r.t, d: n(r.d), c: n(r.c), m: n(r.m), a: n(r.a) };
}
// Dates this device's profile changes: a unit whose value differs from the one
// recorded is stamped now (or just after the latest time seen), a unit that is
// gone is recorded as deleted. On the first run for an account, what the device
// holds dates from the last cloud copy it saw, and its unconfirmed changes (and
// deletions) from just after it, so the first merge decides as the old whole-
// blob rule did: the cloud wins if it is newer, entries only here are kept.
function _stampProfileChanges(now){
  const uid = getCurrentUserId();
  if(!uid || !_isHydrated()) return null;
  const units = _profileUnits(_profileBlobNow());
  let r = _profileClockLoad(), dirty = false;
  if(!r){
    const s = Date.parse(_profileSeenAt() || ''), S = isFinite(s) ? s : 0, pend = _P().profile;
    r = { userId: uid, h: {}, t: {}, d: pend ? S + 1 : 0, c: S, m: S + 1, a: pend ? S + 1 : -Infinity };
    Object.keys(units).forEach(k => { r.h[k] = _unitHash(k, units[k]); });
    dirty = true;
  }
  // A photo that a full device left out of its saved copy (saveLocalCache) was
  // not deleted: forget it here, and merge with the cloud before the next
  // upload (a blob without it would delete it everywhere). Its copy comes back.
  const P = 'userProfile.photoData';
  if(!_has(units, P) && localStorage.getItem(PHOTO_OUT_KEY) === uid){
    if(_has(r.h, P) || _has(r.t, P)){ delete r.h[P]; delete r.t[P]; dirty = true; }
    _clearProfileSeen();
  }
  const stamp = Math.max(now, r.m + 1);
  let changed = false;
  Object.keys(units).forEach(k => { const hk = _unitHash(k, units[k]); if(r.h[k] !== hk){ r.h[k] = hk; r.t[k] = stamp; changed = true; } });
  Object.keys(r.h).forEach(k => { if(!_has(units, k)){ delete r.h[k]; r.t[k] = stamp; changed = true; } });
  if(changed){ r.m = stamp; dirty = true; }
  if(dirty) lsSet(PROFILE_CLOCK_KEY, r);
  return r;
}
// The clock that goes up with the blob (deletions older than PROFILE_TOMBSTONE_DAYS are dropped).
function _profileClockOut(r, now){
  const t = {}, cut = now - PROFILE_TOMBSTONE_DAYS * 86400000;
  Object.keys(r.t).forEach(k => { const v = r.t[k]; if(typeof v === 'number' && isFinite(v) && (_has(r.h, k) || v >= cut)) t[k] = v; });
  return { d: isFinite(r.d) ? r.d : 0, t };
}
// After a merge: record what this device now holds, dated by the merge.
function _profileClockReset(clock, confirmed, known, now){
  const uid = getCurrentUserId();
  if(!uid) return;
  const units = _profileUnits(_profileBlobNow());
  const h = {}, t = {}, counts = new Map(), cut = now - PROFILE_TOMBSTONE_DAYS * 86400000;
  let d = 0, best = 0, m = Math.max(known, confirmed);
  Object.keys(units).forEach(k => {
    h[k] = _unitHash(k, units[k]);
    const v = clock[k];
    if(typeof v === 'number' && isFinite(v)){ const n = (counts.get(v) || 0) + 1; counts.set(v, n); if(n > best){ best = n; d = v; } }
  });
  Object.keys(clock).forEach(k => {
    const v = clock[k];
    if(typeof v !== 'number' || !isFinite(v)) return;
    if(v > m) m = v;
    if(_has(h, k)){ if(v !== d) t[k] = v; }
    else if(v >= cut) t[k] = v;
  });
  lsSet(PROFILE_CLOCK_KEY, { userId: uid, h, t, d, c: confirmed, m });
}
// The cloud now holds everything dated ≤ m (an upload of it was confirmed).
function _profileConfirmed(m){
  const r = _profileClockLoad();
  if(!r) return;
  r.c = Math.max(r.c, m); r.a = -Infinity;
  lsSet(PROFILE_CLOCK_KEY, r);
}
// The profile blob as this device holds it (uploaded by cloudSaveProfile).
// INVARIANT: every field here is per-account — authLogout() resets each one
// (gate 6 parses this literal).
function _profileBlobNow(){
  // Read customHIITs from localStorage at save time (it may not be defined globally yet on first call)
  let cHIITs = [];
  try { cHIITs = JSON.parse(localStorage.getItem('maxgainz_custom_hiits') || '[]'); } catch(e){}
  return {
    userProfile,
    todayProg,
    customWorkouts,
    customHIITs: cHIITs,
    userPath,
    pathHistory: Array.isArray(pathHistory) ? pathHistory : [],
    bodyWeightLog,
    measurementsLog: Array.isArray(measurementsLog) ? measurementsLog : [],
    dailyNotes: (dailyNotes && typeof dailyNotes === 'object' && !Array.isArray(dailyNotes)) ? dailyNotes : {},
    sessionFeel: (sessionFeel && typeof sessionFeel === 'object' && !Array.isArray(sessionFeel)) ? sessionFeel : {},
    onboarded: !!localStorage.getItem('maxgainz_onboarded'),
    pbLifts: Array.isArray(pbLifts) ? pbLifts : [],
    prefs: {
      speedUnit:    localStorage.getItem('userSpeedUnit')    || 'mph',
      weightUnit:   localStorage.getItem('userWeightUnit')   || 'kg',
      audioEnabled: userPreferences.audioEnabled,
      runnerLevel:  localStorage.getItem('userRunnerLevel')  || 'intermediate',
      trackRPE:     !!userPreferences.trackRPE,
      periodize:    !!userPreferences.periodize,
      activeMinTarget: (typeof _clampActiveTarget === 'function') ? _clampActiveTarget(userPreferences.activeMinTarget) : (userPreferences.activeMinTarget || 150),
      rotateExercises: userPreferences.rotateExercises !== false,
      demoSex:      userPreferences.demoSex === 'female' ? 'female' : 'male',
      ai:           _aiPrefsNormalize(userPreferences.ai)
    }
  };
}
// A queued weight change loses to the cloud's copy when that copy was changed
// after it (on another device): the cloud's value is taken and the change
// dropped from the queue. Returns how many were taken (rows: custom_weights).
function _takeNewerCloudWeights(rows, p){
  let n = 0;
  (Array.isArray(rows) ? rows : []).forEach(r => {
    const name = r && r.exercise_name;
    if(typeof name !== 'string' || name.startsWith('__') || !_has(p.weights, name)) return;
    const at = p.weightsAt[name], cm = Date.parse(r.updated_at || '');
    if(typeof at !== 'number' || !isFinite(cm) || cm <= at || typeof r.weight !== 'number' || !isFinite(r.weight)) return;
    customWeights[name] = r.weight;
    delete p.weights[name]; delete p.weightsAt[name];
    n++;
  });
  if(n) _savePending();
  return n;
}
function _markSynced(){
  const uid = getCurrentUserId();
  if(uid) lsSet(LAST_SYNC_KEY, { userId: uid, at: new Date().toISOString() });
}
function _lastSyncedAt(){
  const v = lsGet(LAST_SYNC_KEY, null);
  return (v && v.userId === getCurrentUserId() && v.at) ? v.at : null;
}

// Pure: the status line text. status ∈ syncing|uploading|synced|local|offline|error|auth.
function _syncLabel(status, pendingCount, lastSyncedIso, signedIn, nowMs){
  const n = pendingCount || 0;
  const waiting = n ? ' · ' + n + ' waiting to sync' : '';
  if(!signedIn) return '💾 Saved on this device · not signed in';
  if(status === 'syncing' || status === 'uploading') return '🔄 Syncing…';
  if(status === 'synced'){
    let when = '';
    if(lastSyncedIso){
      const d = new Date(lastSyncedIso);
      if(!isNaN(d)){
        const now = new Date(typeof nowMs === 'number' ? nowMs : Date.now());
        const hm = String(d.getHours()).padStart(2,'0') + ':' + String(d.getMinutes()).padStart(2,'0');
        when = ' · ' + (d.toDateString() === now.toDateString() ? hm : d.toLocaleDateString('en-GB',{day:'numeric',month:'short'}) + ' ' + hm);
      }
    }
    return '☁️ Synced to account' + when;
  }
  if(status === 'auth')    return '⚠️ Sign in again to sync · saved on this device' + waiting;
  if(status === 'offline') return '📱 Offline · saved on this device' + waiting;
  if(status === 'error')   return '⚠️ Sync failed · saved on this device' + waiting;
  return '💾 Saved on this device' + waiting; // 'local'
}

// Derive the honest status from real state and publish it.
function _recomputeSyncStatus(){
  if(typeof isAuthenticated !== 'function' || !isAuthenticated()){ setSyncStatus('local'); return; }
  if(_cloudLoadInFlight){ setSyncStatus('syncing'); return; }
  if(_syncInFlight || _sessUploading.size){ setSyncStatus('uploading'); return; }
  if(_pendingCount() > 0){
    setSyncStatus(_lastSyncError === 'auth' ? 'auth' : (navigator.onLine === false ? 'offline' : (_lastSyncError ? 'error' : 'local')));
    return;
  }
  setSyncStatus('synced');
}

function _scheduleRetry(){
  if(typeof isAuthenticated !== 'function' || !isAuthenticated()) return;
  if(_lastSyncError === 'auth' || _syncRetryTimer) return;
  if(_pendingCount() === 0) return;
  _syncBackoff = Math.min(60000, Math.max(2000, _syncBackoff * 2));
  _syncRetryTimer = setTimeout(() => {
    _syncRetryTimer = null;
    if(navigator.onLine === false) return; // the 'online' event resumes it
    if(!_cloudLoadedThisPage) cloudLoadAll(); // load first (merges, then flushes)
    else flushPending();
  }, _syncBackoff);
}

// Upload one session; assigns cloud_id only on a confirmed insert.
async function _uploadSession(s){
  if(!s || s.cloud_id) return true;
  // Give the session its idempotency key BEFORE the first attempt and persist
  // it, so every retry (this page or after a reload) reuses the same id.
  if(!s.client_id){ s.client_id = _newClientId(); saveLocalCache(); }
  const u = s.client_id;
  if(_sessUploading.has(u)) return false;
  _sessUploading.set(u, s);
  try {
    const res = await cloudSaveSession(s, { silent: true });
    const id = Array.isArray(res) && res[0] && res[0].id;
    if(!id){
      // Outcome unknown (the insert may have landed with the response lost).
      // With confirmed client_id upserts a retry is idempotent. Otherwise plain
      // inserts aren't, so the next retry must go back through cloudLoadAll():
      // its merge adopts a row that did land (same client_id, or same time,
      // name and content) and only re-uploads sessions that are really missing.
      if(_sessClientIdSupported !== true) _cloudLoadedThisPage = false;
      return false;
    }
    const p = _P();
    const di = p.deletedKeys.findIndex(e => _delEntryMatches(e, s));
    if(di >= 0){
      // Deleted locally while the POST was in flight → delete the new cloud row too.
      p.deletedKeys.splice(di, 1);
      if(!p.deletes.includes(id)) p.deletes.push(id);
      _savePending();
    } else {
      // cloudLoadAll's merge may have swapped `s` for a copy while the POST was
      // in flight — tag the live copy too, or it would be uploaded twice.
      let live = null;
      try { live = completedSessions.find(x => x && x !== s && !x.cloud_id && x.client_id === u) || null; } catch(e){}
      [s, live].forEach(o => { if(o){ o.cloud_id = id; delete o._needsUpload; } });
      saveLocalCache();
    }
    _markSynced();
    return true;
  } finally {
    _sessUploading.delete(u);
  }
}

// Push every pending change. Single-flight; failures stay queued and back off.
function flushPending(){
  if(typeof isAuthenticated !== 'function' || !isAuthenticated()) return Promise.resolve(false);
  if(_syncInFlight) return _syncInFlight;
  _syncInFlight = (async () => {
    _recomputeSyncStatus();
    let ok = true;
    const p = _P();
    const same = () => getCurrentUserId() === p.userId; // abort if the account changes mid-flush
    if(p.profile && _isHydrated()){
      if(await cloudSaveProfile({ silent: true }) === null) ok = false;
    }
    if(Object.keys(p.weights).length){
      // Queued weights may be hours old: one with a newer value in the cloud
      // (changed on another device since) takes that value instead of overwriting it.
      const rows = await sbFetch('custom_weights?user_id=eq.' + p.userId + '&select=exercise_name,weight,updated_at', { silent: true });
      if(!same()) return false;
      if(!Array.isArray(rows)) ok = false;
      else if(_takeNewerCloudWeights(rows, p)){ applyCustomWeights(); saveLocalCache(); }
    }
    for(const name of (ok ? Object.keys(p.weights) : [])){
      if(!same()) return false;
      if(await cloudSaveWeight(name, p.weights[name], { silent: true }) === null) ok = false;
    }
    for(const id of p.deletes.slice()){
      if(!same()) return false;
      const r = await sbFetch('sessions?id=eq.' + encodeURIComponent(id), { method: 'DELETE', silent: true });
      if(r === null){ ok = false; continue; }
      const i = p.deletes.indexOf(id);
      if(i >= 0) p.deletes.splice(i, 1);
      _savePending(); _markSynced();
    }
    for(const id of p.metas.slice()){
      if(!same()) return false;
      const drop = () => { const i = p.metas.indexOf(id); if(i >= 0) p.metas.splice(i, 1); _savePending(); };
      const s = completedSessions.find(x => x && x.cloud_id === id);
      const meta = s ? _sessMeta(s) : null;
      if(!meta || _sessMetaSupported === false){ drop(); continue; }   // gone, or nothing to copy
      const r = await sbFetch('sessions?id=eq.' + encodeURIComponent(id), { method: 'PATCH', silent: true, body: JSON.stringify({ meta }) });
      if(r === null){
        if(_lastSyncError === 'http' && _isMetaSchemaError(_lastSyncErrorDetail)){
          // sessions.meta not there yet: nothing failed. The extras stay on this device,
          // and the first cloud load after supabase/sessions_meta.sql has run queues them again.
          _sessMetaSupported = false; p.metas.length = 0; _savePending(); _lastSyncError = null; break;
        }
        ok = false; continue;
      }
      _sessMetaSupported = true;
      drop(); _markSynced();
    }
    if(_cloudLoadedThisPage){
      for(const s of completedSessions.filter(x => x && !x.cloud_id)){
        if(!same()) return false;
        if(!_cloudLoadedThisPage){ ok = false; break; } // a failed insert forces a reload+merge first
        if(!(await _uploadSession(s))) ok = false;
      }
    }
    return ok;
  })().finally(() => {
    _syncInFlight = null;
    if(_pendingCount() === 0) _syncBackoff = 0;
    else _scheduleRetry();
    _recomputeSyncStatus();
  });
  return _syncInFlight;
}

// ═══ Stash (moved from index.html) ═══
// ── Keeping unsynced work across sign-out / re-login ──
// An expired session is fixed by signing in AGAIN IN PLACE (no wipe), and a
// deliberate sign-out with unsynced work can keep it in a per-account stash
// that is restored only when the SAME account signs back in.
var STASH_KEY = 'maxgainz_stash_v1';

// Pure: the unsynced part of an account's local state, as a JSON-safe record.
function _buildStash(sessions, pending){
  const p = pending || {};
  return {
    at: new Date().toISOString(),
    sessions: (Array.isArray(sessions) ? sessions : []).filter(s => s && !s.cloud_id)
      .map(s => { const o = Object.assign({}, s, { date: s.date instanceof Date ? s.date.toISOString() : s.date }); delete o._needsUpload; return o; }),
    weights: Object.assign({}, p.weights || {}),
    weightsAt: Object.assign({}, p.weightsAt || {}),
    deletes: Array.isArray(p.deletes) ? p.deletes.slice() : [],
    deletedKeys: Array.isArray(p.deletedKeys) ? p.deletedKeys.slice() : [],
    profile: !!p.profile
  };
}
function _stashUnsynced(){
  const uid = getCurrentUserId();
  if(!uid) return 0;
  const st = _buildStash(completedSessions, _P());
  if(st.profile){
    // Unconfirmed profile changes: keep the append-style data (body weight,
    // measurements, notes, custom workouts) — restored and merged on sign-in.
    try {
      st.profileData = JSON.parse(JSON.stringify({
        bodyWeightLog, measurementsLog, dailyNotes, sessionFeel,
        customWorkouts: Array.isArray(customWorkouts) ? customWorkouts : [],
        customHIITs: JSON.parse(localStorage.getItem('maxgainz_custom_hiits') || '[]')
      }));
    } catch(e) { st.profileData = null; st.profile = false; }
  }
  const n = st.sessions.length + Object.keys(st.weights).length + st.deletes.length + st.deletedKeys.length + (st.profile ? 1 : 0);
  if(!n) return 0;
  const all = lsGet(STASH_KEY, {}) || {};
  all[uid] = st;
  lsSet(STASH_KEY, all);
  return n;
}
// Called right after a successful sign-in, before cloudLoadAll().
function _restoreStash(){
  const uid = getCurrentUserId();
  const all = lsGet(STASH_KEY, null);
  if(!uid || !all || typeof all !== 'object' || !all[uid]) return 0;
  const st = all[uid];
  let n = 0;
  (Array.isArray(st.sessions) ? st.sessions : []).forEach(raw => {
    const s = _validateSession(raw);
    if(!s || completedSessions.some(x => _sameSession(x, s))) return;   // two walks on one day are two sessions
    completedSessions.push(s); n++;
  });
  const p = _P();
  Object.keys(st.weights || {}).forEach(k => {
    const w = st.weights[k];
    if(typeof w === 'number' && isFinite(w) && !k.startsWith('__')){
      p.weights[k] = w; customWeights[k] = w; n++;
      const at = st.weightsAt && st.weightsAt[k];
      if(typeof at === 'number' && isFinite(at)) p.weightsAt[k] = at; else delete p.weightsAt[k];
    }
  });
  (st.deletes || []).forEach(id => { if(!p.deletes.includes(id)){ p.deletes.push(id); n++; } });
  (st.deletedKeys || []).forEach(k => { if(!p.deletedKeys.includes(k)) p.deletedKeys.push(k); });
  if(st.profile && st.profileData){
    // Put the kept entries back and mark the profile pending: cloudLoadAll()
    // applies the cloud blob, then merges these local-only entries back in.
    const d = st.profileData;
    if(Array.isArray(d.bodyWeightLog)) bodyWeightLog = d.bodyWeightLog;
    if(Array.isArray(d.measurementsLog)) measurementsLog = d.measurementsLog;
    if(d.dailyNotes && typeof d.dailyNotes === 'object') dailyNotes = d.dailyNotes;
    if(d.sessionFeel && typeof d.sessionFeel === 'object') sessionFeel = d.sessionFeel;
    if(Array.isArray(d.customWorkouts)){
      const cw = (typeof _sanitiseCustomWorkouts === 'function') ? _sanitiseCustomWorkouts(d.customWorkouts) : d.customWorkouts;
      customWorkouts.length = 0; cw.forEach(w => customWorkouts.push(w));
      localStorage.setItem('maxgainz_custom', JSON.stringify(customWorkouts));
    }
    if(Array.isArray(d.customHIITs)){
      const ch = (typeof _sanitiseCustomHIITs === 'function') ? _sanitiseCustomHIITs(d.customHIITs) : d.customHIITs;
      localStorage.setItem('maxgainz_custom_hiits', JSON.stringify(ch));
    }
    p.profile = true; _profileRev++; n++;
  }
  _savePending();
  saveLocalCache(); // stamps this account, so cloudLoadAll() merges + uploads them
  delete all[uid];
  lsSet(STASH_KEY, all);
  return n;
}

// ── CLOUD SYNC ──
// Architecture: localStorage = fast cache, Supabase = source of truth
// On login: always load from Supabase (overrides local cache)
// On write: write-through to Supabase immediately, update local cache
// On load without auth: fall back to local cache

async function cloudSaveSession(s, opts) {
  if(!isAuthenticated()) return null;
  const useCid = !!(s && s.client_id) && _sessClientIdSupported !== false;
  const meta = _sessMetaSupported !== false ? _sessMeta(s) : null;
  const result = await sbFetch(useCid ? 'sessions?on_conflict=user_id,client_id' : 'sessions', {
    method: 'POST',
    silent: !!(opts && opts.silent),
    extraHeaders: useCid ? { 'Prefer': 'resolution=merge-duplicates,return=representation' } : undefined,
    body: JSON.stringify({
      ...(useCid ? { client_id: s.client_id } : {}),
      user_id: getCurrentUserId(),
      date: s.date instanceof Date ? s.date.toISOString() : s.date,
      day: s.day,
      exercises: s.exercises || 0,
      duration_min: s.durationMin || 0,
      volume: s.volume || 0,
      top_lifts: s.topLifts || [],
      set_log: s.setLog || {},
      manual_activity: s.manualActivity || false,
      activity_type: s.activityType || null,
      activity_emoji: s.activityEmoji || null,
      intensity: s.intensity || null,
      xp_awarded: s.xpAwarded || 0,
      ...(meta ? { meta } : {})
    })
  });
  // Checked BEFORE the client_id fallback: its PGRST204 test would match a missing meta column too.
  if(meta && result === null && _lastSyncError === 'http' && _isMetaSchemaError(_lastSyncErrorDetail)){
    console.warn('[sync] sessions.meta unavailable — run supabase/sessions_meta.sql; uploading without the extras');
    _sessMetaSupported = false;
    return cloudSaveSession(s, opts);
  }
  if(meta && Array.isArray(result) && result.length) _sessMetaSupported = true;
  if(useCid){
    if(Array.isArray(result) && result[0] && result[0].id){
      _sessClientIdSupported = true;
    } else if(result === null && _lastSyncError === 'http' && _isClientIdSchemaError(_lastSyncErrorDetail)){
      // Migration not applied yet: fall back to a plain insert for this page.
      console.warn('[sync] sessions.client_id unavailable — run supabase/sessions_client_id.sql; using plain inserts');
      _sessClientIdSupported = false;
      return cloudSaveSession(s, opts);
    }
  }
  return result;
}

// Pending-aware: the delete is queued BEFORE the request and only dequeued on
// a confirmed DELETE, so a failed/offline delete is retried instead of the
// session resurrecting on the next cloudLoadAll().
async function cloudDeleteSession(s) {
  if (!s || typeof isAuthenticated !== 'function' || !isAuthenticated()) return null;
  const p = _P();
  if (!s.cloud_id) {
    // Never confirmed in the cloud — but its POST may be in flight, or may have
    // landed with the response lost. Remember the session (by client_id, never
    // by time and name alone) so either outcome is undone.
    const e = _sessDelEntry(s);
    if (!p.deletedKeys.includes(e)) { p.deletedKeys.push(e); _savePending(); }
    // Settled by the next cloudLoadAll() (or by the in-flight upload itself),
    // so make sure a reload actually happens.
    if (!(s.client_id && _sessUploading.has(s.client_id))) { _cloudLoadedThisPage = false; _scheduleRetry(); }
    _recomputeSyncStatus();
    return null;
  }
  // The session's own row plus any duplicate rows of it seen on the last load.
  const ids = [s.cloud_id].concat((_cloudDupIds[String(s.cloud_id)] || []).filter(x => x !== s.cloud_id));
  ids.forEach(id => { if (!p.deletes.includes(id)) p.deletes.push(id); });
  _savePending();
  let res = [];
  for (const id of ids) {
    const r = await sbFetch('sessions?id=eq.' + encodeURIComponent(id), { method: 'DELETE' });
    if (r === null) { res = null; continue; }
    const i = _P().deletes.indexOf(id);
    if (i >= 0) { _P().deletes.splice(i, 1); _savePending(); }
  }
  if (res !== null) _markSynced();
  else _scheduleRetry();
  _recomputeSyncStatus();
  return res;
}

// Write-through: save a single weight to Supabase immediately
// Pending-aware: queued before the request, dequeued only on a confirmed upsert
// of the SAME value (a newer local change made meanwhile stays queued).
async function cloudSaveWeight(name, weight, opts) {
  if(!isAuthenticated()) return null;
  if(typeof name !== 'string' || name.startsWith('__')) return null; // '__' names are reserved system rows
  const uid = getCurrentUserId();
  const p0 = _P();
  if(typeof weight === 'number' && isFinite(weight)){
    // Dated by the change, not the upload: a retry keeps the original time.
    if(p0.weights[name] !== weight || !_has(p0.weightsAt, name)) p0.weightsAt[name] = Date.now();
    p0.weights[name] = weight; _savePending();
  }
  const at = new Date(_has(p0.weightsAt, name) ? p0.weightsAt[name] : Date.now()).toISOString();
  // on_conflict is required: (user_id, exercise_name) is a unique index, not the
  // primary key, so without it every re-save of an existing exercise is a 409
  // and the change stays queued forever ("N changes waiting to sync").
  const res = await sbFetch('custom_weights?on_conflict=user_id,exercise_name', {
    method: 'POST',
    silent: !!(opts && opts.silent),
    extraHeaders: { 'Prefer': 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify({
      user_id: uid,
      exercise_name: name,
      weight,
      updated_at: at
    })
  });
  if(getCurrentUserId() === uid){
    const p = _P();
    if(res !== null){
      if(p.weights[name] === weight){ delete p.weights[name]; delete p.weightsAt[name]; _savePending(); }
      _markSynced();
    } else {
      _scheduleRetry();
    }
    _recomputeSyncStatus();
  }
  return res;
}

// Write-through: save the profile blob (profile, preferences, logs, notes,
// custom workouts, path) to its __profile__ row in custom_weights (notes column).
// Compare-and-swap: the write names the updated_at of the copy this device last
// merged, so it lands only if no other write came in between. Otherwise the
// server changes nothing ([]): the current copy is fetched, merged in unit by
// unit (_mergeCloudProfileRow) and the write is tried again. A stale page can
// therefore never erase what another device wrote, and a write of this device's
// whose reply was lost is recognised as its own (the merge finds nothing new).
function _profileRowPath(uid){ return 'custom_weights?user_id=eq.' + uid + '&exercise_name=eq.__profile__'; }
async function cloudSaveProfile(opts) {
  if(!isAuthenticated()) return null;
  if(typeof scheduleDashboardSummary === 'function') scheduleDashboardSummary(); // path/prefs changes reach the profile blob only
  // Pending-aware: mark dirty first; cleared only when the cloud confirms an
  // upload of THIS revision (or a later one). Until this device has loaded the
  // account from the cloud at least once (_isHydrated), never upload: in-memory
  // state may still be defaults and would overwrite the real cloud profile.
  const uid = getCurrentUserId();
  _profileRev++; _P().profile = true; _savePending();
  if(!_isHydrated()){ _recomputeSyncStatus(); return false; } // false = held until this device has loaded the account
  _stampProfileChanges(Date.now()); // date the change now, not when the upload runs
  // Serialise uploads (an older blob must never land after a newer one) and
  // coalesce bursts: callers arriving before the queued upload starts share it.
  if(_profileQueued) return _profileQueued;
  const run = _profileChain.then(async () => {
  _profileQueued = null;
  if(getCurrentUserId() !== uid || !isAuthenticated()) return null;
  const silent = !!(opts && opts.silent);
  let res = null;
  for(let attempt = 0; attempt < 4 && res === null; attempt++){
    const rev = _profileRev;
    const rec = _stampProfileChanges(Date.now());
    if(!rec) return null;
    const blob = _profileBlobNow();
    blob._clock = _profileClockOut(rec, Date.now());
    const seen = _profileSeenAt();
    const sentAt = new Date().toISOString();
    const fields = { weight: 0, updated_at: sentAt, notes: JSON.stringify(blob) };
    const r = seen
      ? await sbFetch(_profileRowPath(uid) + '&updated_at=eq.' + encodeURIComponent(seen) + '&select=updated_at', {
          method: 'PATCH', silent, extraHeaders: { 'Prefer': 'return=representation' }, body: JSON.stringify(fields) })
      // No copy seen yet: insert one, unless one exists (then it is merged first).
      : await sbFetch('custom_weights?on_conflict=user_id,exercise_name&select=updated_at', {
          method: 'POST', silent, extraHeaders: { 'Prefer': 'resolution=ignore-duplicates,return=representation' },
          body: JSON.stringify(Object.assign({ user_id: uid, exercise_name: '__profile__' }, fields)) });
    if(getCurrentUserId() !== uid) return null;
    if(!Array.isArray(r)) break;                       // failed: stays pending, retried later
    if(r.length){                                      // landed
      _setProfileSeen((r[0] && r[0].updated_at) || sentAt);
      _profileConfirmed(rec.m);
      if(rev === _profileRev){ _P().profile = false; _savePending(); }
      res = r;
      break;
    }
    // Refused: the cloud copy is not the one this device last merged (another
    // device wrote, or this device's earlier write landed with its reply lost),
    // or there is none. Merge the current copy, then try again.
    const cur = await sbFetch(_profileRowPath(uid) + '&select=updated_at,notes', { silent });
    if(getCurrentUserId() !== uid) return null;
    if(!Array.isArray(cur)) break;
    const row = cur.find(x => x && x.notes);
    if(!row){ _clearProfileSeen(); continue; }        // none: the next attempt inserts it
    const n = _mergeCloudProfileRow(row);
    if(n < 0) _setProfileSeen(row.updated_at);         // unreadable copy: this device's replaces it
    else if(n === 0){ res = []; break; }               // the cloud already holds all of it
  }
  if(getCurrentUserId() === uid){
    if(res !== null) _markSynced();
    else _scheduleRetry();
    _recomputeSyncStatus();
  }
  return res;
  });
  _profileQueued = run;
  _profileChain = run.catch(() => null);
  return run;
}

// Load everything from Supabase — sessions, weights, profile
// This is the source of truth on login and app start
// Fetch EVERY session row, paging past PostgREST's per-request cap. (A single
// `order=date.asc&limit=500` used to return only the OLDEST 500 — anything newer
// never loaded and its local copy was re-uploaded as a duplicate.) Returns null
// if any page fails, so a partial list is never mistaken for the full history.
// Keyset paging by id: each page starts AFTER the last id seen, so a row
// deleted on another device mid-load cannot shift the next page and make it
// skip a row (offset paging did). The result keeps the old date order.
async function _fetchAllSessionRows(userId){
  const pageSize = 500, maxPages = 40;
  const rows = [];
  let after = null;
  for(let page = 0; page < maxPages; page++){
    const chunk = await sbFetch('sessions?user_id=eq.' + userId + '&order=id.asc&limit=' + pageSize
      + (after !== null ? '&id=gt.' + encodeURIComponent(after) : ''));
    if(!Array.isArray(chunk)) return null;
    chunk.forEach(r => rows.push(r));
    if(chunk.length < pageSize) return _sortSessionRows(rows);
    const last = chunk[chunk.length - 1];
    if(!last || last.id == null || String(last.id) === String(after)) return null;   // no progress: refuse a partial list
    after = String(last.id);
  }
  return null; // > 20,000 sessions: refuse to treat a truncated list as complete
}
// Pure: the order the old query returned (date, then id).
function _sortSessionRows(rows){
  const t = r => { const v = new Date(r && r.date).getTime(); return isFinite(v) ? v : 0; };
  return rows.slice().sort((a, b) => (t(a) - t(b)) || (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0));
}

// Merges the cloud's __profile__ row into this device's state, unit by unit and
// both ways (_mergeProfileUnits), applies the result and records its times.
// Returns how many units the cloud copy lacks — the profile stays pending until
// they are uploaded — or -1 if the row cannot be read (then nothing changes).
function _mergeCloudProfileRow(row){
  let blob = null;
  try { blob = JSON.parse(row.notes); } catch(e) { console.warn('Profile blob parse error:', e); }
  if(!_isPlainObj(blob)) return -1;
  const now = Date.now(), p = _P();
  const rowMs = Date.parse(row.updated_at || '');
  const U = isFinite(rowMs) ? _clockMs(rowMs, now) : 0;
  const local = _profileUnits(_profileBlobNow());
  let lc, conf;
  if(_isHydrated()){
    const r = _stampProfileChanges(now);
    lc = { d: r.d, t: r.t, a: r.a };
    conf = r.c;
  } else {
    // Not loaded on this device yet: what it holds may be defaults, so the cloud
    // wins — except entries it logged itself (kept while its profile is pending,
    // e.g. restored from a sign-out stash) and its path history.
    const t = {};
    Object.keys(local).forEach(k => { const f = _unitField(k); if(f === 'pathHistory' || (p.profile && _has(PROFILE_CARRY, f))) t[k] = -0.5; });
    lc = { d: -Infinity, t, a: -Infinity };
    conf = -Infinity;
  }
  // A unit this device holds that the cloud copy lacks, with no deletion time
  // there: deleted elsewhere if the cloud already had it (dated ≤ conf), else
  // simply not uploaded yet.
  const m = _mergeProfileUnits(local, lc, _profileUnits(blob), _profileClockFromBlob(blob, U, conf + 0.5, now));
  _applyProfileBlob(_profileFromUnits(m.units));
  let newest = -Infinity;
  Object.keys(m.clock).forEach(k => { if(m.clock[k] > newest) newest = m.clock[k]; });
  _profileClockReset(m.clock, m.fromLocal ? conf : Math.max(conf, newest), U, now);
  _setProfileSeen(row.updated_at);
  p.profile = m.fromLocal > 0;
  if(m.fromLocal) _profileRev++;   // an upload already in flight lacks the merge: it must not clear this
  _savePending();
  return m.fromLocal;
}
// Applies a profile blob (a merge result) to this device's state. The cloud's
// data is untrusted input: user-named collections (their names reach HTML) and
// Path records are sanitised when the sanitisers are available.
function _applyProfileBlob(blob){
  if(typeof _shrinkStoredPhoto === 'function') setTimeout(() => { _shrinkStoredPhoto(); }, 0);   // a full-size photo from another device is stored small
  // Fields the blob does not set start from defaults: a new user never inherits
  // a previous user's in-memory state.
  Object.keys(userProfile).forEach(k => delete userProfile[k]);
  Object.assign(userProfile, { firstName:'', lastName:'', email:'', gender:'', dob:'', heightCM:180, weight:80 });
  if (Array.isArray(blob.customWorkouts) && typeof _sanitiseCustomWorkouts === 'function') blob.customWorkouts = _sanitiseCustomWorkouts(blob.customWorkouts);
  if (Array.isArray(blob.customHIITs) && typeof _sanitiseCustomHIITs === 'function') blob.customHIITs = _sanitiseCustomHIITs(blob.customHIITs);
  if (blob.userPath && typeof _sanitisePath === 'function') blob.userPath = _sanitisePath(blob.userPath);
  if (Array.isArray(blob.pathHistory) && typeof _sanitisePathHistory === 'function') blob.pathHistory = _sanitisePathHistory(blob.pathHistory);
  if (_isPlainObj(blob.userProfile)) Object.assign(userProfile, blob.userProfile);
  if (typeof blob.todayProg === 'string' && blob.todayProg) todayProg = blob.todayProg;
  if (Array.isArray(blob.customWorkouts)) {
    customWorkouts.length = 0;
    blob.customWorkouts.forEach(w => customWorkouts.push(w));
    localStorage.setItem('maxgainz_custom', JSON.stringify(customWorkouts));
  }
  if (Array.isArray(blob.customHIITs)) {
    // Update local store and merge into runtime HIIT array
    localStorage.setItem('maxgainz_custom_hiits', JSON.stringify(blob.customHIITs));
    if(typeof customHIITs !== 'undefined'){
      customHIITs.length = 0;
      blob.customHIITs.forEach(w => customHIITs.push(w));
    }
    // Merge into HIIT array (avoid duplicates)
    blob.customHIITs.forEach(w => {
      if(w && !HIIT.find(h => h.name === w.name)) HIIT.push(w);
    });
  }
  if (blob.prefs) {
    if (blob.prefs.speedUnit)  { localStorage.setItem('userSpeedUnit',  blob.prefs.speedUnit);  userPreferences.speedUnit  = blob.prefs.speedUnit;  }
    if (blob.prefs.runnerLevel){ localStorage.setItem('userRunnerLevel', blob.prefs.runnerLevel); userPreferences.runnerLevel = blob.prefs.runnerLevel; }
    if (blob.prefs.weightUnit) { localStorage.setItem('userWeightUnit', blob.prefs.weightUnit); userPreferences.weightUnit = blob.prefs.weightUnit; }
    if (blob.prefs.audioEnabled !== undefined) {
      userPreferences.audioEnabled = !!blob.prefs.audioEnabled;
      localStorage.setItem('userAudioEnabled', userPreferences.audioEnabled ? '1' : '0');
    }
    if (blob.prefs.trackRPE !== undefined) {
      userPreferences.trackRPE = !!blob.prefs.trackRPE;
      localStorage.setItem('maxgainz_trackRPE', userPreferences.trackRPE ? '1' : '0');
    }
    if (blob.prefs.periodize !== undefined) {
      userPreferences.periodize = !!blob.prefs.periodize;
      localStorage.setItem('maxgainz_periodize', userPreferences.periodize ? '1' : '0');
    }
    if (blob.prefs.activeMinTarget !== undefined && typeof _clampActiveTarget === 'function') {
      userPreferences.activeMinTarget = _clampActiveTarget(blob.prefs.activeMinTarget);
      localStorage.setItem('maxgainz_activeMinTarget', String(userPreferences.activeMinTarget));
    }
    if (blob.prefs.rotateExercises !== undefined) {
      userPreferences.rotateExercises = !(blob.prefs.rotateExercises === false || blob.prefs.rotateExercises === 0 || blob.prefs.rotateExercises === '0' || blob.prefs.rotateExercises === 'false');
      localStorage.setItem('maxgainz_rotateExercises', userPreferences.rotateExercises ? '1' : '0');
    }
    if (blob.prefs.demoSex === 'male' || blob.prefs.demoSex === 'female') {
      userPreferences.demoSex = blob.prefs.demoSex;
      localStorage.setItem('userDemoSex', blob.prefs.demoSex);
    }
    if (blob.prefs.ai !== undefined) {
      userPreferences.ai = _aiPrefsMerge(userPreferences.ai, blob.prefs.ai);
      try { localStorage.setItem(AI_PREFS_KEY, JSON.stringify(userPreferences.ai)); } catch(e){}
      if (typeof _renderAiSettings === 'function') _renderAiSettings();
    }
  }
  if (blob.userPath) {
    userPath = blob.userPath;
    localStorage.setItem('maxgainz_path', JSON.stringify(userPath));
  } else {
    // No path in the profile — ensure local state matches
    userPath = null;
    localStorage.removeItem('maxgainz_path');
  }
  // Completed-path history (the merge keeps every path either side holds)
  if (Array.isArray(blob.pathHistory)) {
    pathHistory = blob.pathHistory.filter(p => p && p.id);
    localStorage.setItem('maxgainz_pathHistory', JSON.stringify(pathHistory));
  }
  // Restore onboarded flag from cloud so it survives new devices/browsers
  if (blob.onboarded) {
    localStorage.setItem('maxgainz_onboarded', '1');
  }
  // Body weight log, body measurements, daily notes (keyed by date) and
  // post-session check-ins (keyed by date|workout)
  if (Array.isArray(blob.bodyWeightLog)) bodyWeightLog = blob.bodyWeightLog;
  if (Array.isArray(blob.measurementsLog)) measurementsLog = blob.measurementsLog;
  if (_isPlainObj(blob.dailyNotes)) dailyNotes = blob.dailyNotes;
  if (_isPlainObj(blob.sessionFeel)) sessionFeel = blob.sessionFeel;
  // Personal Best tile set
  if (Array.isArray(blob.pbLifts)) {
    pbLifts = (typeof _sanitisePBLifts === 'function') ? _sanitisePBLifts(blob.pbLifts) : blob.pbLifts;
    try { localStorage.setItem('maxgainz_pbLifts', JSON.stringify(pbLifts)); } catch(e){}
  }
}

async function cloudLoadAll() {
  if(!isAuthenticated()) return false;
  const userId = getCurrentUserId();
  // FETCH FIRST. Nothing local is reset until BOTH requests have succeeded: a
  // failed or partial load must leave this device's data exactly as it was
  // (previously the profile/path were wiped up front, and a later save could
  // then upload that blank state over the real cloud profile).
  _cloudLoadInFlight = true;
  setSyncStatus('syncing');
  // cloud_ids this device knew before fetching: only these can be judged
  // "deleted on another device" (an upload may land while we page).
  const _preFetchIds = new Set(completedSessions.filter(s => s && s.cloud_id).map(s => s.cloud_id));
  let sessRows = null, weightRows = null;
  try {
    [sessRows, weightRows] = await Promise.all([
      _fetchAllSessionRows(userId),
      sbFetch('custom_weights?user_id=eq.' + userId)
    ]);
  } catch(e) {
    sessRows = weightRows = null;
  } finally {
    _cloudLoadInFlight = false;
  }

  if (!Array.isArray(sessRows) || !Array.isArray(weightRows) || getCurrentUserId() !== userId) {
    // Failed, partial, or the account changed mid-request: report it honestly
    // and keep everything local. Never "synced".
    if (getCurrentUserId() === userId) {
      setSyncStatus(_lastSyncError === 'auth' ? 'auth' : (navigator.onLine === false ? 'offline' : 'error'));
      _scheduleRetry();
    }
    return false;
  }

  _dashWeightsOk = false; // state is reset below; no dashboard push until weights+profile reload
  const _pend = _P();
  // Drop sessions whose delete is still queued, and undo uploads that landed for
  // sessions deleted before they had a cloud_id (key match) — queue those ids.
  sessRows = sessRows.filter(r => !_pend.deletes.includes(r.id));
  const _profileRow = weightRows.find(r => r && r.exercise_name === '__profile__' && r.notes);

  // Cloud is authoritative, BUT we no longer blindly discard local sessions —
  // that silently lost any workout logged offline that never reached the cloud.
  // Conflict-safe merge instead: keep cloud copies, preserve local-only
  // (unsynced) sessions, and re-upload them. Gated to the SAME user (via the
  // userId stamped in the local cache) so a previous account's data can never
  // leak in after a re-login on a shared device.
  if (Array.isArray(sessRows)) {
    let _cachedUserId = null;
    try { const _raw = localStorage.getItem(STORAGE_KEY); if(_raw) _cachedUserId = (JSON.parse(_raw) || {}).userId || null; } catch(e){}
    const _sameUser = _cachedUserId && _cachedUserId === userId;
    // A local copy that HAS a cloud_id which is no longer in the (complete,
    // paginated) cloud list was deleted on another device — drop it instead of
    // letting the merge re-upload it. Only sessions without a cloud_id are
    // genuinely local-only.
    const _cloudIds = new Set(sessRows.map(r => r.id));
    const _localSnapshot = _sameUser ? completedSessions.filter(s => s && (!s.cloud_id || _cloudIds.has(s.cloud_id) || !_preFetchIds.has(s.cloud_id))) : [];

    const cloudArr = sessRows.map(r => ({
      cloud_id: r.id,
      date: new Date(r.date),
      day: r.day,
      exercises: r.exercises,
      durationMin: r.duration_min,
      volume: r.volume,
      topLifts: r.top_lifts || [],
      setLog: r.set_log || {},
      manualActivity: r.manual_activity,
      activityType: r.activity_type,
      activityEmoji: r.activity_emoji,
      intensity: r.intensity,
      xpAwarded: r.xp_awarded,
      ...(r.client_id ? { client_id: r.client_id } : {}),
      ...(_sessMeta(r.meta) || {})
    })).filter(c => {
      // Deleted here before its upload was confirmed: a row that landed goes too.
      const hit = _pend.deletedKeys.filter(e => _delEntryMatches(e, c));
      if (!hit.length) return true;
      if (!_pend.deletes.includes(c.cloud_id)) _pend.deletes.push(c.cloud_id);
      // An entry from an older version (a bare key) is used once, as it was.
      hit.forEach(e => { if (e.slice(0, 2) !== 'j:') _pend.deletedKeys.splice(_pend.deletedKeys.indexOf(e), 1); });
      _savePending();
      return false;
    });
    // An entry whose upload is not in flight is settled: its rows (if any) are queued above.
    const _before = _pend.deletedKeys.length;
    _pend.deletedKeys = _pend.deletedKeys.filter(_delEntryInFlight);
    if (_pend.deletedKeys.length !== _before) _savePending();

    // Older builds could insert the same session twice; the merge shows one, so
    // remember every row of it — deleting the session deletes all of them.
    _cloudDupIds = {};
    _cloudSessionGroups(cloudArr).forEach(g => { if (g.ids.length > 1) _cloudDupIds[String(g.c.cloud_id)] = g.ids.slice(); });

    const merged = _mergeSessions(_localSnapshot, cloudArr).map(s => _validateSession(s) || s);
    completedSessions.length = 0;
    merged.forEach(s => completedSessions.push(s));
    _normalizeSessionWeights(completedSessions); // repair amended-weight sessions

    // Extras this device holds that the cloud row lacks (logged before sessions.meta
    // existed, or applied after the upload): copy them up (flushPending below).
    if (_sessMetaSupported !== false) {
      const _cloudMeta = {};
      sessRows.forEach(r => { _cloudMeta[String(r.id)] = JSON.stringify(_sessMeta(r.meta)); });
      completedSessions.forEach(s => {
        if (s && s.cloud_id != null && Object.prototype.hasOwnProperty.call(_cloudMeta, String(s.cloud_id))
            && JSON.stringify(_sessMeta(s)) !== _cloudMeta[String(s.cloud_id)]) _queueSessionMeta(s);
      });
    }

    // Local-only (offline) sessions are re-uploaded by flushPending() below —
    // it keeps them queued until the cloud confirms, with retry/backoff.
    const _toUpload = completedSessions.filter(s => !s.cloud_id).length;
    if(_toUpload){ console.log('[sync] recovering', _toUpload, 'offline session(s)'); saveLocalCache(); }
  }

  // Load weights + profile blob
  if (Array.isArray(weightRows)) {
    _takeNewerCloudWeights(weightRows, _pend); // a queued change older than the cloud's copy gives way to it
    weightRows.forEach(r => {
      if (typeof r.exercise_name === 'string' && r.exercise_name.startsWith('__')) {
        // Reserved system rows (the __profile__ blob, merged below; the
        // __dashboard__ summary) are never exercise weights — skip them.
      } else if (Object.prototype.hasOwnProperty.call(_pend.weights, r.exercise_name)) {
        // A local weight change the cloud hasn't confirmed — keep the local value.
      } else {
        customWeights[r.exercise_name] = r.weight;
      }
    });
    if (_profileRow) {
      // Unit by unit, both ways: this device's unconfirmed changes and another
      // device's newer ones both survive (a pending upload follows if needed).
      _mergeCloudProfileRow(_profileRow);
    } else if (!_pend.profile) {
      // No profile in the cloud: reset to defaults — a new user never inherits a
      // previous user's in-memory state. (With local changes pending, this
      // device's profile is the only copy: flushPending() below uploads it.)
      Object.keys(userProfile).forEach(k => delete userProfile[k]);
      Object.assign(userProfile, { firstName:'', lastName:'', email:'', gender:'', dob:'', heightCM:180, weight:80 });
      userPath = null;
      localStorage.removeItem('maxgainz_path');
    }
    applyCustomWeights();
    _dashWeightsOk = true; // safe to publish a dashboard summary: profile/path are hydrated
  }

  // Update local cache from cloud data
  saveLocalCache();
  lsSetRaw(HYDRATED_KEY, userId); // this device now holds the account's real cloud state
  _markSynced();
  _cloudLoadedThisPage = true;
  // Push anything still pending (offline sessions, queued deletes, local-wins
  // profile, unconfirmed weights). The status stays "Syncing…" until it's done,
  // and only reads "Synced to account" when nothing is left.
  flushPending();
  _recomputeSyncStatus();
  return true;
}

// ── Session match key + conflict-safe merge (moved from DATA-INTEGRITY HELPERS) ──
// Stable match key for a session: finish timestamp (to the second) + day. A
// local copy and its cloud copy of the SAME session match even if sub-second
// precision differs across the Supabase round-trip. Distinct sessions can
// share one: older builds saved every backdated activity at noon exactly, so
// matching also compares client_id and content (_mergeSessions).
function _sessionKey(s){
  if(!s || !s.date) return '?';
  const d = s.date instanceof Date ? s.date : new Date(s.date);
  const iso = isNaN(d) ? String(s.date) : d.toISOString().slice(0,19);
  return iso + '|' + (s.day || '');
}

// Conflict-safe merge of local + cloud session lists. Cloud copies are
// authoritative (they carry cloud_id). A local copy is matched to its cloud row
// by cloud_id, then client_id, then — only a row without a client_id (older
// builds, plain inserts) — time + name + content, each row at most once. Any
// other local session is unsynced/offline: kept, never folded into another
// (two walks logged for one day are two sessions), and flagged for re-upload
// (_needsUpload). A matched local copy keeps the extras (SESS_META_KEYS) its
// cloud copy lacks; where both have one, the cloud's wins.
function _mergeSessions(localArr, cloudArr){
  const groups = _cloudSessionGroups(cloudArr), byId = new Map(), byCid = new Map(), byKey = new Map();
  groups.forEach(g => {
    if(g.cid && !g.c.client_id) g.c.client_id = g.cid;
    g.ids.forEach(id => byId.set(String(id), g));
    if(g.cid) byCid.set(g.cid, g);
    const k = _sessionKey(g.c);
    byKey.set(k, (byKey.get(k) || []).concat([g]));
  });
  const keep = (s, g) => {
    g.taken = true;
    SESS_META_KEYS.forEach(f => { if(g.c[f] === undefined && s[f] !== undefined) g.c[f] = s[f]; });
    if(s.client_id && !g.c.client_id) g.c.client_id = s.client_id;   // same session: keep the id it was uploaded under
  };
  const rest = [], extra = [];
  (localArr || []).forEach(s => {
    if(!s) return;
    const g = (s.cloud_id != null && byId.get(String(s.cloud_id))) || (s.client_id && byCid.get(s.client_id)) || null;
    if(g) keep(s, g); else rest.push(s);
  });
  rest.forEach(s => {
    const fp = _sessFingerprint(s);
    const g = s.cloud_id == null ? ((byKey.get(_sessionKey(s)) || []).find(x => !x.taken && !x.cid && x.fp === fp) || null) : null;
    if(g) keep(s, g); else extra.push(Object.assign({}, s, { _needsUpload: true }));
  });
  return groups.map(g => g.c).concat(extra).sort((a, b) => new Date(a.date) - new Date(b.date));
}
