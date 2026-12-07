# Rollout registry

The source of truth in code is `ROLLOUT_REGISTRY` in `index.html`. This page mirrors it. Gate 26 in `tests/check.py` fails if any of these are true:

- a flag key exists in the app but not in the registry;
- the registry disagrees with the real flag functions for any stored value;
- a key is missing from this page.

Every flag is stored per device in `localStorage`. Support can read the active configuration in **Profile → Data health → Configuration · this device**. That section shows the build (`APP_VERSION`), each flag's state and whether it is the default or was set on this device. It also shows a one-line support code.

Bump `APP_VERSION` (format `YYYY.MM.DD`, optionally with a suffix) on every production push.

## Flags

| Key | Feature | Fresh device | Audience | Kill switch | Scope | Owner | Removal condition |
|---|---|---|---|---|---|---|---|
| `maxgainz_p4_reminders` | Training-day reminders card | **On** (the reminder itself stays off until the user turns it on) | Everyone | `?p4=0` on a device; unset `PUSH_ENABLED` on the server to stop all sends | device + account | Phase 4 | 4 weeks after rollout (25 Nov 2026) → keep the server kill switch, delete this key |
| `maxgainz_p3_offline` | Offline downloads | **On** (since build 2026.11.26.18). Only a stored `'0'` turns it off | Everyone | `?p3=0` (stores `'0'`; a list like `?p3=share` leaves it on) | device | Phase 3 | 4 weeks after the default switch with no opt-outs needed → delete this key |
| `maxgainz_p3_discover` | Programme finder | **Off** | Beta via `?p3=discover` | `?p3=0` | device | Phase 3 | Decide default-on once the Priority 3 accessibility pass covers the filters → then delete this key |
| `maxgainz_p3_share` | Private share links | **Off** | Beta via `?p3=share` | `?p3=0` | device + account | Phase 3 | Decide default-on after 4 weeks of beta links with no privacy reports → then delete this key |
| `maxgainz_ai_v1` | AI features (master) | **Off**. Switched on at sign-in for accounts in the `ai_beta` table (`supabase/ai_beta.sql`), marked `maxgainz_ai_cohort='beta'` | Controlled AI beta (accounts you add to `ai_beta`); `?ai=` for testing | `?ai=0` (stores `'0'`: never re-enrolled); remove the account from `ai_beta`; unset `AI_ENABLED` on the server to refuse every call | device + account consent | Phase 2 · AI | Priority 6 beta proves value → replace with an account-level cohort, then delete this key |
| `maxgainz_ai_coach` | AI Today coach card (needs master) | **Off** | Controlled AI beta | `?ai=0` | device | Phase 2 · AI | With `maxgainz_ai_v1` |
| `maxgainz_nl_log` | AI typed sets (needs master) | **Off** | Controlled AI beta | `?ai=0` | device | Phase 2 · AI | With `maxgainz_ai_v1` |
| `maxgainz_ai_recap` | AI weekly recap (needs master) | **Off** | Controlled AI beta | `?ai=0` | device | Phase 2 · AI | With `maxgainz_ai_v1` |

There are two kinds of flag:

- **Opt-in** flags are on only when the key is `'1'`.
- **Opt-out** flags are on unless the key is `'0'`.

AI features also need the account's own consent, and the server checks that consent. A flag only decides whether the feature is shown.

### Fresh device today

A new install with no URL parameters gets:

- the reminders card;
- offline downloads (Plan → Offline media), but not the programme finder or share links;
- no AI.

Support code: `mg <build> p3:100 ai:0000- rem:10 sw:?`

## One layout for everyone

Since 7 Dec 2026 every device gets the simplified navigation (Today · Plan · Progress · Profile), the Profile list with its pages, and the four colour themes. These are no longer flags:

- the one-time "A simpler layout" notice and its **Use classic navigation** button are gone;
- the Profile switch for the navigation and the `?p5=0` Profile opt-out are gone;
- `maxgainz_nav_v2`, `maxgainz_nav_notice_v1` and `maxgainz_p5_profile` are no longer read. Stored values are left alone (see below).

The classic nav bar is still in the page, hidden, because older code addresses its ids. The old Profile markup is still the source the list moves its controls from.

No migration touches workout data, the pending sync queue or account settings.

## Removing legacy paths

A legacy path can be removed only when all of these hold:

1. it has been the default for everyone for at least 4 weeks;
2. there has been no rollback and no report that needs it;
3. no gate or other feature still reads its DOM or key (check with `grep` and the gate suite).

Removing a legacy path then means:

1. delete the old DOM and code;
2. remove the key from `ROLLOUT_REGISTRY` and this table;
3. leave the stored `localStorage` value untouched. It is harmless, and deleting it gains nothing.

Planned order:

1. reminders device flag (`maxgainz_p4_reminders`);
2. the hidden classic nav bar's markup, once nothing addresses its ids.
