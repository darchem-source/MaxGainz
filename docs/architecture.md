# Architecture: moving out of the single file

Max Gainz ships as one `index.html` of about 31,000 lines. That stays true for users: the service worker caches the page, and a page that needs a second file can open offline without it. For example, an older worker caches the new page but not the new file, and the app then fails to start in the gym.

So code moves out **for editing and testing**, not for loading.

## How a module works

1. **Write the code in `app/<name>.js`.** It is a classic script, so its top-level declarations are shared globals exactly as before. It must not touch the DOM at load time.
2. **Run `python3 tools/bundle.py`.** This copies each file in `tools/bundle.py: MODULES` into a marked region at the very top of the page's script:

   ```
   // ==== BEGIN MODULE app/rollout.js — generated: edit app/rollout.js, then run python3 tools/bundle.py ====
   ...exact file contents...
   // ==== END MODULE app/rollout.js ====
   ```

3. **Gate 33 checks the result:**
   - the region equals the file;
   - the module is at the top;
   - nothing it declares is declared again elsewhere;
   - no flag key appears in code outside it.

   It also loads the module file on its own, with only browser-API stubs and no HTML parsing, and runs its tests there.

   Modules are bundled in `MODULES` order: the first at the very top of the script, each next one directly after the previous region.

4. **Gate 34 checks `app/sync.js`:** region equals the file, nothing it declares is declared again in `index.html`, no DOM or toasts. It then loads the file on its own in `jsc`: first bare (load time must not call into `index.html`), then with hand-written stubs for browser APIs, `sbFetch` and the documented run-time dependencies, and runs the queue scenarios (per-account normalisation, dequeue only on confirmed success, a failed weight upsert stays queued, `on_conflict=user_id,exercise_name` on every `custom_weights` upsert, keyset paging, merge, stash). `python3 tools/mutate_modules.py` plants bugs and confirms the gate catches each one; run it whenever a module gate or module changes.

5. **Gate 35 checks `app/session.js`** the same way (region, no duplicate declarations, no DOM), then loads it in `jsc` with nothing but a console stub and runs its scenarios: the state's empty shape at load, last-time sets, set delta, repeat-set, next-step text, Epley 1RM, the cooldown picker and trained groups, and the workout kept across restarts (`maxgainz_workout_v1`: round trip, and which account, age and HIIT-clock rules refuse a restore) inserting an exercise mid-session, and Today's list once the day is done (the latest session of that day; one row per logged exercise). Gate 44 checks the page side: every start path asks before replacing a running workout, the device copy is saved, restored and cleared at the right moments, updates wait for the workout to end, and swaps keep logged sets.

6. **Gate 36 checks the AI modules:** both `app/ai-validators.js` regions (in `index.html` and in `core.mjs`) equal the file, no validator is declared again in either host, the validators stay pure (they run on the server), and `app/ai.js` has no DOM. The validators then run on their own with only a console; `app/ai.js` runs with `app/rollout.js` (its documented earlier-module dependency), the validators and stubs for the gate order, consent and notes, pain, grounding, the 401 retry, timeout, server consent-off, beta enrolment and the local stores.

7. **Gate 37 checks `app/rules.js`:** region, no duplicate declarations, pure (no storage, network or app state). It loads alone with only a console, then with `app/session.js`, and runs the rules: the session contract, the weight repair, the rank ladder, XP and comeback, week keys and streaks (also under `TZ=Pacific/Kiritimati` and `TZ=America/Los_Angeles`, because this Mac sits at UTC+0 in winter, where a UTC bug would be invisible), weight steps, the adaptive engine's main rules, rotation, recency, balance, measurements and next-day ranking.

A module listed in `ALSO_INTO` is copied into a marked region of each named file as well. Editing that region by hand fails gate 33 (drift) and gate 36.

### Run-time vs load-time dependencies

A module may call functions or read state that still live in `index.html` **when its functions run**, never while the script loads. Every such dependency is listed in the module's header comment; the standalone test stubs exactly those.

The other gates still read the whole page, so every existing test keeps covering the moved code.

Never edit inside a region by hand. Gate 33 fails, and the next `bundle.py` run overwrites the edit.

## Order (from the next-priorities brief)

| # | Module | Status |
|---|---|---|
| 1 | Rollout and configuration registry: `app/rollout.js` (registry, `APP_VERSION`, every flag key, URL switch and flag function, nav migration rules, AI beta plan) | **Done**, build 2026.11.25.9 |
| 2 | Sync and pending-operation queue: `app/sync.js` (pending queue `maxgainz_pending_v1`, `_P`, `flushPending`, retry/backoff, `_uploadSession`, stash, `cloudSave*`/`cloudDeleteSession`/`cloudLoadAll`, keyset paging, `_sessionKey` + `_mergeSessions`). UI that drives it (`retrySync`, `confirmSignOut`, re-auth, save toasts, the status line) stays in `index.html`. Run-time dependencies on `index.html` are listed at the top of the file | **Done**, build 2026.11.25.10 |
| 3 | Active-session state, pure parts: `app/session.js` (declarations of the running workout's state; last-time sets, set delta, repeat-set, next-step text, `calc1RM`, `_buildCooldown`, `_sessionTrainedGroups`) | **Done (pure parts)**, build 2026.11.25.11 |
| 3b | Active-session transitions: `app/session.js` gains `_resetSessionLog` (all four start paths), `_recordSetValues` (rep dialog, typed sets, repeat set, swipe-to-log), `_markSetDone`, `_buildSessionRecord` (what `finishSession` saves; its old code unchanged inside, inputs passed in) and `_sessionPhase`. A refactor, not a move: proven equal to the old code by a differential run over 3,000 random workouts. Timers, DOM, XP, saving and the timed / core-circuit / AMRAP set paths stay in `index.html` | **Done**, build 2026.11.25.14 |
| 4 | AI validation and client: `app/ai-validators.js` is the **one source** of the validators, bundled into both `index.html` and `netlify/functions/ai/core.mjs` (`ALSO_INTO` in `tools/bundle.py`); `app/ai.js` holds consent merge, the call gate, `_aiCall` / `_aiPost`, the local audit and metrics stores, beta enrolment and the server consent sync. UI stays in `index.html` (consent toggles, intro cards, AI health HTML, every AI surface) | **Done**, build 2026.11.25.12 |
| 5 | Data contracts and pure training rules: `app/rules.js` (`_validateSession`, `_normalizeSessionWeights`, `_localYMD`; ranks, prestige, session XP, comeback bonus; week keys and streaks; weight steps, rep targets and the adaptive coaching engine `getLiftState`; rotation; recency and muscle-balance verdict; measurement deltas; next-path-day ranking). All pure; depends only on `calc1RM` from `app/session.js`. Glue that gathers app state (`buildLiftHistory`, `_calcMuscleGroupShare`, achievement checks) stays in `index.html` | **Done**, build 2026.11.25.13 |
| 6 | Step A (this release): `sw.js` precaches every module and serves `/app/*.js` network-first per version with an offline fallback (`MODULE_CAPS` tells the page); `/app/*` is `no-cache` on Netlify. Data moved out for later file loading: `app/media.js` (`EX_GIF_MAP`, `EX_MEDIA_FILES`, `EX_VIDEO_MAP`; `tests/gen_media_manifest.py` now writes there) and `app/profile-icons.js` (`PROFILE_ICONS`, ~140 KB), both `LAZY_CANDIDATES` in `tools/bundle.py`. Step B (load them as files) shipped for both — see below | **Done**: step A build 2026.11.25.15, step B build 2026.12.14.2 |

### Sync model after the December 2026 audit (batch B)

`app/sync.js` no longer lets "the cloud win" whole. The comments in that file are the reference; in short:

- **Profile blob** (`__profile__` row): merged part by part. Each field, preference, log entry, note, custom workout and path entry carries the time it last changed (`_clock` in the blob; `maxgainz_profile_clock_v1` on the device), and the later change wins. A deletion keeps its time for 180 days, so an old copy cannot bring the entry back. Uploads are compare-and-swap on the row's `updated_at`: the server refuses a write over a copy this device has not merged, and the device merges and retries.
- **Weights:** the queue keeps when each weight changed (`weightsAt`) and sends that time as `updated_at`. A newer cloud value wins, both when the queue is flushed and on load. Finishing a workout saves only the weights of exercises with logged sets that changed (`_changedWorkingWeights`).
- **Sessions:** a session's identity is its `client_id`. Time + name + content are used only for rows without one, each row matched once. A queued delete remembers `{client_id, key, fingerprint}`, so deleting one of two same-time activities spares the other. Buttons pass a session reference (`_sessRef`), never an array index.
- **A full device** saves the history without the photo and marks it (`maxgainz_photo_out_v1`), so the missing photo is not synced as a deletion. Photos are stored at most 256 px.

### Privacy after the December 2026 audit (batch C)

- **Deleting an account** calls `rpc/delete_my_account` (`supabase/delete_account.sql`) first. In one transaction, and only for `auth.uid()`, it deletes the workouts and the profile row, the feedback the account sent and its rate-limit rows, and then the login in `auth.users`. That cascades to the auth identities and sessions (every device is signed out) and to every table that references `auth.users` with `ON DELETE CASCADE`. The script installs nothing unless its role may delete logins and row security cannot hide rows from the function. The device is cleared only after the server confirmed. If the server refused, nothing was deleted and the app says so. If there was no reply, the app says the account may not be deleted. If the function is not installed (404 `PGRST202`), the app deletes what it can reach, signs the login out on every device and says the sign-in (email) still exists. Gate 46 also checks that every table in `supabase/` that holds a `user_id` either cascades from `auth.users` or is emptied by the function. Not covered: Supabase's own auth audit log, and a second device that uploads within the hour its access token stays valid (it leaves rows no account can reach).
- **Sign-out** ends this device's session on the server (`/auth/v1/logout?scope=local`, so other devices stay signed in), so a copied refresh token stops working. It runs in the background with the tokens captured before they were cleared, after the reminder cleanup (at most 8 s), and refreshes an expired access token first. The reminder cleanup now also ends only this device's session.
- **Untrusted data** (imported files, the cloud profile, storage): Path records go through `_sanitisePath` / `_sanitisePathHistory`, at start-up, on import and in `_applyProfileBlob`. Well-formed records come back unchanged, so cleaning never makes a "changed here" upload by itself. `_validateSession` keeps an activity emoji only if it has no ASCII at all. The exercise video is built as a `<video>` element from an absolute https URL (`_httpsUrl`), never as HTML. The render spots for Path numbers and the calendar emoji are escaped as well.
- **HIIT list:** `HIIT[0 … HIIT_BUILTIN_COUNT-1]` are the built-in workouts. Sign-out cuts the list back to them, so the next account on the device never sees the previous account's custom HIITs.

### Numbers after the December 2026 audit (batch D)

- **XP is a history, not a snapshot.** A week counts once it has 3 sessions, runs and walks included (`_qualifyingWeeks` in `app/rules.js`), and is dated by its third session. Every run of 2+ such weeks in a row earns its streak bonus (`_weekRuns`), dated when the run got to its length. A run that ends keeps its bonus, and the streak achievements check the longest run ever (`getLongestWeekStreak`, `getLongestActivityStreak`). So adding sessions in date order never lowers total XP. Weeks follow each other by calendar date (`_weekKeyAfter`), so the weeks of the clock changes (167 and 169 hours) do not break a run.
- **XP history:** `getXPEvents({ dated:true })` dates each achievement by the first session at which it was earned (`_achievementDate`). An achievement its sessions cannot date (best lifts, Path weeks, form guide, custom workouts) shows no date and is listed last. `_xpHistoryRows` lists newest first; at the same time, the later event comes first (the achievement above the session that earned it).
- **Core circuits** are saved as one set per move per round, with the rounds in `setLog[name].circuit`. "Sets per muscle group" counts the rounds (`_groupSetsOf`), and so do the volume estimates (`_volumeSets`: Muscle Balance, heatmap, compound/isolation, imbalance). Entries saved before the rounds were kept count their `sets`, which were rounds then.
- **Plan counts:** the briefing, Today's plan adherence and the Path tab count the Path's own sessions (`_pathSessionCounter`: no activities, and an Extra only when it is one of the Path's add-ons), from the Path's start (`_briefingPlan`). The Path tab's Adherence covers the finished Path weeks only (`_pathAdherenceSoFar`) and shows "–" in week 1. The Progress "Sessions" tile counts the week as Today does, activities included.
- **Dates are the user's.** Path start, end, week and completion dates, and the CSV export, use the local calendar date (`_localYMD`, `_ymdDaysBetween`); UTC is a day behind just after midnight in summer. The AMRAP and EMOM clocks read the wall clock, so minutes with the phone locked still pass, and EMOM logs one set for every minute that has passed.
- **What is shown is what is used.** The end-of-workout PR uses the weights logged in the sets (the plan only when no set has a weight). Swipe-to-log logs the reps the stepper shows for the next open set. The estimates use the latest logged body weight (`_currentBodyWeightKg`); a new latest entry also becomes the profile's weight. A re-download keeps the video tier the programme was saved with.
- **Achievements:** PR Collector counts exercises whose first weight was later beaten, each once. Night Owl and Early Bird use the session's own clock (start = end − duration; activities do not count; a session past midnight is late, not early). Weekend Warrior needs a Saturday and the Sunday right after it. Path Builder and Path Devotee count non-Extra workouts since the first Path was started (`_pathSinceMs`: the current Path, past Paths, and `userProfile.pathSince`, which keeps the start of a cancelled Path).
- Gate 47 checks all of this with the page's own functions in JavaScriptCore (fake clock and timers, two time zones), plus the wiring the scenarios cannot reach.

### Rules for each slice

- Move code without changing it. Compare the lines before and after; only comments and markers may be added.
- Bump `APP_VERSION`.
- Make the module self-contained, or give it an explicit, documented dependency on an earlier module.
- Run `python3 tests/check.py`. All gates must stay green.
- Replace inline `on…=` handlers in any surface the slice touches.

8. **Gate 38 checks the module files:** `sw.js` `MODULE_FILES` equals `MODULES`, is precached (`SHELL.push`), and `CACHE_NAME` was bumped; the real `sw.js` runs in `jsc` (install precache, network-first per version, older versions dropped, offline exact/install-copy/504, server errors not cached, only same-origin GETs of `/app/*.js`, `MODULE_CAPS`); `/app/*` is `no-cache`; lazy candidates are data only and load with no globals; and the page does **not** load module files yet.

## When the page can load modules as files

Loading modules as separate files is what would actually shrink the initial page. It needs a service-worker release first that:

- precaches every module;
- serves `/app/` network-first, keyed by a version query, with a cached fallback.

That release has to be **live and activated** before any page that needs those files ships. Otherwise the offline-start problem above returns. Plan it as its own release with a two-step rollout.

### Status (slice 6)

**Step A shipped in build 2026.11.25.15** (`sw.js` with `CACHE_NAME = 'maxgainz-v4'`). Step B may ship only after that worker is live **and activated** on the devices that matter (users accept the "Update available" banner, or the app is fully closed and reopened). To check a device: in the console, post `{type:'MODULE_CAPS'}` to `navigator.serviceWorker.controller` with a `MessageChannel`; it answers with the module list.

**Step B, first module: shipped December 2026.** `app/profile-icons.js` is in `LOAD_AS_FILES` (`tools/bundle.py`): it has no region in `index.html` (the page is about 140 KB smaller) and `_loadProfileIcons()` adds `<script src="app/profile-icons.js?v=<APP_VERSION>">` the first time the picture picker is drawn. If the file cannot be fetched the picker shows a message with a retry, and `selectProfileIcon` does nothing; the avatar itself never needed the file (`userProfile.photoData`). Gate 38 allows exactly `LOAD_AS_FILES`, requires the version query and the failure handling, and `tools/mutate_modules.py app/profile-icons.js` covers it. `PROFILE_ICONS` is on the undeclared-global allowlist in `tests/check.py`.

**Step B, second module: `app/media.js`, shipped in build 2026.12.14.2.** The v4 worker had been live since 1 Dec and `app/profile-icons.js` had loaded as a file since 5 Dec. `app/media.js` is in `LOAD_AS_FILES`, so the page is about 23 KB smaller. Unlike the icons, a workout needs it, including offline, so:
- `_loadMedia()` adds `<script src="app/media.js?v=<APP_VERSION>">` at startup (`DOMContentLoaded`). sw.js precaches the file and serves it network-first with the cached copy as the offline fallback. If it cannot be fetched, the loader resolves false and a later caller retries. Opening the form guide is such a caller.
- `index.html` reads `EX_GIF_MAP`, `EX_MEDIA_FILES` and `EX_VIDEO_MAP` only through `_media()` / `_mediaReady()`. Until the file has run, `_media()` gives empty maps, so demos fall back to the next layer (the V2 clip or the text cues) instead of throwing.
- Offline media is never deleted, downloaded or removed without the manifest. Empty maps would make every cached file look stale or orphaned. `_offlineStaleKeys` returns nothing, `_offlineReadCache` waits for the file and does nothing without it, and `offlineDownload` and `_offlineRemoveKey` wait for it or say the media list could not be loaded.
- When the file arrives, `_mediaArrived()` redraws an open form guide that lacks a layer the maps now give, and the offline card.
- `tests/check.py` runs the gates on the inline script plus `app/media.js`, as the running app has both. Gate 38 also fails on a direct map read in `index.html`, a loader without retry, no startup load, or no form-guide retry. It runs the real offline functions without the maps against a fake cache and checks that nothing is deleted, downloaded or removed. `tools/mutate_modules.py app/media.js` proves 11 planted bugs are caught.

No module is left to move: the other modules are code the page runs at load time, and they stay inlined.

The original recipe, kept for reference:
1. Start with `app/profile-icons.js` (only the profile picture picker and avatar use it). Remove its region from `index.html`, add `app/profile-icons.js` to a new `LOAD_AS_FILES` list in `tools/bundle.py`, and load it with `<script src="app/profile-icons.js?v=<APP_VERSION>" defer>` (or lazily when the picker opens). Make the avatar renderer fall back to the emoji when `PROFILE_ICONS` is not defined yet.
2. Change gate 38's "page does not load module files" check to allow exactly `LOAD_AS_FILES`.
3. Media manifests (`app/media.js`) are needed in a workout offline: only move them once step A has been live for a while, and load them before the session screen can open.

## Build credits (Netlify free plan)

Every Netlify build costs credits, and they ran out on 26 Nov 2026. `netlify.toml` runs `tools/netlify_ignore.sh` before each build. It skips the build (exit 0) when:

- the commits since the last build touch only `docs/`, `tests/`, `tools/`, `supabase/`, `*.md` or `.gitignore`;
- or it is a Deploy Preview for a branch not named `release/*`.

Anything unexpected builds: no previous build, an unknown commit, a manual "Trigger deploy" of the same commit. Gate 39 runs the script against a scratch repo.

**How to release:**

1. Push one `release/<date>` branch and open one PR. That is the only preview build.
2. Test on the preview.
3. Push `main` once.

Fixes found during testing go onto the same branch; each push there is one more preview build.
