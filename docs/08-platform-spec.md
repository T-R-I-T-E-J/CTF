# 08. Platform Specification

What each page and action must do. Appearance is decided in the UI phase.

## 1. Page map

```mermaid
flowchart TB
  L[Landing] --> R[Register / sign in]
  R --> J[Join event with code]
  J --> T[Create or join team]
  T --> H[Event home]
  H --> CL[Challenges]
  CL --> CD[Challenge detail]
  H --> LB[Leaderboard]
  H --> TM[My team]
  H --> RU[Rules and briefing]
  CD --> N[[Nexus, separate domain]]
  R -->|staff| AD[Admin panel]
```

## 2. Participant pages

| Page | Shows | Actions | Empty or special state |
|---|---|---|---|
| **Landing** | What this is, public events | Sign in, register | No events: "Nothing scheduled yet" |
| **Register** | Name, email, password, event code | Create account | Email in use: offer sign-in, without confirming more than needed |
| **Team** | Create, or enter invite code | Create, join, leave before start | Full team: explain and suggest creating one |
| **Event home** | Time left, announcements, score, rank, copy state | Enter Nexus, submit flag | Before start: countdown and briefing |
| **Challenges** | Title, points, level, solved or not | Open | Workshop also shows the vulnerability type |
| **Challenge detail** | Brief, hints, who solved first, explanation when allowed | Reveal hint, enter, submit | Hint cost shown before revealing |
| **Leaderboard** | Rank, team, score, time of last solve | – | Frozen: clear notice with the time |
| **My team** | Members, invite code, solves, hints used | Copy code, remove member (captain, before start) | – |
| **Rules** | Scope, rules, AI policy, data notice | Accept once per event | Entry refused until accepted |

The flag box appears on both Event home and Challenge detail and behaves identically.

## 3. Actions and rules

| Action | Allowed when | Main checks |
|---|---|---|
| Register | Event code valid, event Open (or Running workshop) | Password at least 10 characters |
| Create team | In the event, no team yet | Name unique, 3 to 30 characters |
| Join team | Team has space, membership not locked | Space checked and taken in one transaction |
| Remove or leave | Before a competition starts | Captain cannot leave without passing on the role; a last member leaving deletes the team |
| Accept rules | Any time | Rules version recorded |
| Enter Nexus | Event Running, rules accepted, team active | One entry request per team every 2 seconds |
| Reset copy | Event Running | Once every 5 minutes, with a warning that Nexus data is lost |
| Submit flag | Event Running | Steps in document 03, section 6 |
| Reveal hint | Event Running | In order: hint 2 needs hint 1. Free after solving |

Every check happens on the server. The page may also hide a button, but that is only for convenience.

## 4. Messages

| Situation | Message |
|---|---|
| Correct | "Correct. +200 points for Lost and found." With hints: "+150 points (200, less 50 for hints)." |
| Already solved | "Your team already solved Lost and found." |
| Wrong, or another team's flag | "That flag is not correct." |
| Wrong shape | "Flags look like NEXUS{…}. Check that you copied all of it." Counts as an attempt |
| Too many attempts | "Too many attempts. Try again in 24 seconds." |
| Copy starting | "Preparing your Nexus site. This usually takes a few seconds." |
| No places free | "All Nexus sites are in use. You are next when one is free. The organisers have been told." |
| Copy failed | "Your Nexus site could not start. Try again. If that does not help, press Reset or ask an organiser." |
| Paused | "The event is paused. Your work is saved." |
| Ended | "The event has ended. Results will be published here." |

Never reveal that a submitted flag belongs to another team.

## 5. Staff password reset

1. Staff member chooses "Create reset link" for a person and confirms their identity face to face or by a known contact.
2. The platform shows a link once. It is random, stored only as a hash, works once, and expires after 30 minutes.
3. The person sets a new password. All their existing sessions end.
4. The audit log records who created it. Staff cannot see or choose the password. Only an owner can create links for staff accounts.

## 6. Event settings

| Setting | Workshop start value | Competition start value |
|---|---|---|
| `max_team_size` | 3 | 4 |
| `late_join` | on | off |
| `hint_costs` | off | on |
| `show_category` | on | off |
| `explanations` | after solving | after event |
| `leaderboard` | on | on |
| `freeze_minutes_before_end` | none | 30 (from Phase 2) |
| `ai_policy` | allowed, declare | chosen by organiser |
| `max_active_copies` | 30 | 30 |
| `idle_sleep_minutes` | 30 | 30 |

Phase 1 competitions run without a freeze.

## 7. Shared formats

These live in `packages/contracts`. Changing one is always its own task.

**Entry pass:** signed with Ed25519, issuer `platform`, audience `gateway`.

| Field | Meaning |
|---|---|
| `jti` | Unique ID; the gateway accepts it once |
| `eventId`, `teamId`, `userId`, `copyId` | Who is entering, and where |
| `iat`, `exp` | Issued, and expires 60 seconds later |

**Copy settings,** sent by the platform to the controller:

| Field | Meaning |
|---|---|
| `copyId`, `eventId`, `teamId` | Identity |
| `image` | Exact release, by digest |
| `switches` | For each challenge: `vulnerable` or `fixed` |
| `seed` | Random-looking text that shapes this team's data |
| `flags` | This team's flags, for switched-on challenges only |

**Copy states:** `creating`, `ready`, `asleep`, `resetting`, `failed`, `deleted`.

**Company manifest:**

```yaml
name: nexus
version: 0.1.0
memory_mb: 384
health_path: /healthz
challenges:
  - code: C05
    title: Lost and found
    category: example-category
    rating: { finding: 1, knowledge: 2, steps: 1, obstacles: 0, tooling: 1 }
    flag_mode: per_team
    needs: []
```

The platform calculates the level and points from the rating. An organiser may move a challenge one level after a playtest, with a reason.

## 8. Alerts

| Kind | Raised when | Priority |
|---|---|---|
| `other_team_flag` | A valid flag of another team is submitted | High |
| `copy_failed` | A copy fails twice in 5 minutes | High |
| `copies_full` | A team has to wait | High |
| `lab_unreachable` | Controller silent for 60 seconds | High |
| `backup_missed` | No backup for 30 minutes during an event | High |
| `quick_solve` | Solved with fewer than 5 requests to that copy | Review |
| `many_wrong` | 50 wrong answers from one team in an hour | Review |

"Review" alerts never lead to action on their own. A skilled player who took notes earlier may legitimately solve something in few requests after a reset.

## 9. Working well on the day

- The leaderboard must stay readable at 200 rows.
- Times are stored in UTC and shown in the event's time zone, with the zone named.
- Pressing a button twice must never submit twice, unlock twice or reset twice.
- If the live connection to the server fails, the page says so and keeps any typed flag.
- Colour is never the only sign of solved, failed or frozen.
