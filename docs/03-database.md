# 03. Database Design

Two kinds of database, never connected:

- **Platform database:** one PostgreSQL database holding real accounts and scores.
- **Nexus databases:** small SQLite files inside each team's copy, holding only fictional data.

## 1. People, teams and events

```mermaid
erDiagram
  USERS ||--o{ TEAM_MEMBERS : joins
  TEAMS ||--|{ TEAM_MEMBERS : has
  EVENTS ||--o{ TEAMS : hosts
  UNIVERSITIES |o--o{ USERS : "belongs to"
  UNIVERSITIES |o--o{ TEAMS : represents
  EVENTS ||--o{ ANNOUNCEMENTS : shows
  USERS {
    uuid id PK
    text email UK
    text display_name
    text staff_role "null for participants"
    uuid university_id FK
    timestamptz disabled_at
  }
  UNIVERSITIES {
    uuid id PK
    text name UK
    text status
  }
  EVENTS {
    uuid id PK
    text name
    text mode "workshop or competition"
    text status
    text join_code UK
    timestamptz starts_at
    timestamptz ends_at
    timestamptz freeze_at
    int max_team_size
    jsonb settings
  }
  TEAMS {
    uuid id PK
    uuid event_id FK
    uuid university_id FK
    uuid captain_id FK
    text name
    text invite_code UK
    text status "active, unranked, disqualified"
  }
  TEAM_MEMBERS {
    uuid team_id PK
    uuid user_id PK
    uuid event_id FK
    timestamptz joined_at
  }
  ANNOUNCEMENTS {
    uuid id PK
    uuid event_id FK
    text body
    timestamptz published_at
  }
```

- A team belongs to one event. People can form different teams for the next one.
- `TEAM_MEMBERS` is unique on `(event_id, user_id)`, so nobody can be in two teams at one event. A combined foreign key `(team_id, event_id)` keeps the event correct.
- Team names are unique within an event, ignoring upper and lower case.
- Password and session tables come from the authentication library (Better Auth, document 07) and are not redesigned here.
- Two small supporting tables: `RULE_ACCEPTANCES` (user, event, rules version, time) and `RESET_LINKS` (user, hashed token, created by, expires, used), as described in document 08.
- `UNIVERSITIES` is created early but unused until Phase 4.

## 2. Challenges

```mermaid
erDiagram
  TARGET_APPS ||--o{ APP_RELEASES : has
  TARGET_APPS ||--o{ CHALLENGES : contains
  CHALLENGES ||--o{ CHALLENGE_VERSIONS : has
  CHALLENGE_VERSIONS ||--o{ HINTS : has
  EVENTS ||--o{ EVENT_APPS : uses
  APP_RELEASES ||--o{ EVENT_APPS : "pinned by"
  EVENTS ||--o{ EVENT_CHALLENGES : offers
  CHALLENGE_VERSIONS ||--o{ EVENT_CHALLENGES : "pinned by"
  TARGET_APPS {
    uuid id PK
    text slug UK
    text name
  }
  APP_RELEASES {
    uuid id PK
    uuid app_id FK
    text version
    text image_digest
    jsonb manifest
  }
  CHALLENGES {
    uuid id PK
    uuid app_id FK
    text code
    text status
  }
  CHALLENGE_VERSIONS {
    uuid id PK
    uuid challenge_id FK
    int version
    text title
    text brief
    text category
    text explanation
    text flag_mode "per_team or static"
    jsonb rating "five scores 0 to 3"
    timestamptz locked_at
  }
  HINTS {
    uuid id PK
    uuid challenge_version_id FK
    int position
    text body
    int cost_percent
  }
  EVENT_APPS {
    uuid event_id PK
    uuid release_id PK
  }
  EVENT_CHALLENGES {
    uuid id PK
    uuid event_id FK
    uuid challenge_version_id FK
    int points
    int position
    int flag_version
    boolean enabled
  }
```

- `points` is copied into `EVENT_CHALLENGES` when the event is prepared and cannot change after the event starts. Later rating changes never alter an old event.
- A version is locked once used in a started event. Edits create a new version.
- The image is pinned by its digest, not a tag, so an event always runs exactly what was tested.

## 3. Flags, submissions and scores

```mermaid
erDiagram
  TEAMS ||--o{ ISSUED_FLAGS : receives
  EVENT_CHALLENGES ||--o{ ISSUED_FLAGS : for
  TEAMS ||--o{ SUBMISSIONS : makes
  TEAMS ||--o{ SOLVES : earns
  SUBMISSIONS ||--o| SOLVES : causes
  EVENT_CHALLENGES ||--o{ SOLVES : for
  TEAMS ||--o{ HINT_UNLOCKS : opens
  HINTS ||--o{ HINT_UNLOCKS : of
  TEAMS ||--o{ SCORE_ENTRIES : accumulates
  ISSUED_FLAGS {
    uuid id PK
    uuid event_id FK
    uuid team_id FK "null if static"
    uuid event_challenge_id FK
    bytea fingerprint
  }
  SUBMISSIONS {
    uuid id PK
    uuid team_id FK
    uuid user_id FK
    uuid matched_flag_id FK
    text result
    text wrong_text "wrong answers only"
    inet ip
    timestamptz created_at
  }
  SOLVES {
    uuid id PK
    uuid team_id FK
    uuid event_challenge_id FK
    uuid submission_id FK
    timestamptz solved_at
  }
  HINT_UNLOCKS {
    uuid team_id PK
    uuid hint_id PK
    uuid user_id FK
    timestamptz unlocked_at
  }
  SCORE_ENTRIES {
    bigint id PK
    uuid event_id FK
    uuid team_id FK
    text kind "solve, hint, correction"
    int points
    uuid source_id
    uuid created_by FK
    text reason
    timestamptz created_at
  }
```

- `ISSUED_FLAGS` stores a **fingerprint** (SHA-256), not the flag. The flags are long and random, so a leaked table does not reveal them. `(event_id, fingerprint)` is unique, which makes checking a single lookup.
- `SOLVES` is unique on `(team_id, event_challenge_id)`. If two teammates submit together, only one earns points.
- `SCORE_ENTRIES` is **add-only**. The application's database user has no permission to update or delete rows. `(kind, source_id)` is unique for solves and hints, so nothing is counted twice.
- `result` is one of: `correct`, `already_solved`, `wrong`, `other_team`.

## 4. Lab and oversight

```mermaid
erDiagram
  TEAMS ||--o{ LAB_COPIES : owns
  APP_RELEASES ||--o{ LAB_COPIES : runs
  LAB_SERVERS ||--o{ LAB_COPIES : hosts
  LAB_COPIES ||--o{ COPY_ACTIONS : records
  EVENTS ||--o{ ALERTS : raises
  EVENTS ||--o{ AUDIT_LOG : records
  LAB_SERVERS {
    uuid id PK
    text name UK
    text public_url
    int max_copies
    boolean accepting
  }
  LAB_COPIES {
    uuid id PK
    uuid team_id FK
    uuid release_id FK
    uuid server_id FK
    text state
    timestamptz last_active_at
  }
  COPY_ACTIONS {
    uuid id PK
    uuid copy_id FK
    uuid user_id FK
    text action
    timestamptz created_at
  }
  ALERTS {
    uuid id PK
    uuid event_id FK
    text kind
    jsonb details
    text status
    uuid handled_by FK
    text outcome
  }
  AUDIT_LOG {
    bigint id PK
    uuid event_id FK
    uuid actor_id FK
    text action
    text subject
    jsonb before
    jsonb after
    timestamptz created_at
  }
```

- `LAB_COPIES` allows one copy per team and release.
- `AUDIT_LOG` is add-only and never contains passwords, flags or keys.

## 5. Life of an event

```mermaid
stateDiagram-v2
  [*] --> Draft
  Draft --> Open: registration opens
  Open --> Running: start
  Running --> Paused
  Paused --> Running
  Running --> Ended: time is up
  Paused --> Ended
  Ended --> Final: results published
  Final --> [*]
```

| Status | Join | Enter Nexus | Submit | Change points |
|---|---|---|---|---|
| Draft | No | Staff only | Staff only | Yes |
| Open | Yes | No | No | Yes |
| Running | Workshop only | Yes | Yes | **No** |
| Paused | No | No | No | No |
| Ended | No | No, unless opened for practice | No | No |
| Final | No | Practice, if opened | No | No |

Resuming after a pause offers to extend the end time by the length of the pause. The server's clock decides whether a submission was in time.

## 6. Accepting a flag safely

One database transaction:

1. Confirm the event is running, the user is in the team, the team is active, and the attempt limit is not exceeded.
2. Trim spaces, convert to the standard letter case, calculate the fingerprint and look it up within this event.
3. **No match:** save as `wrong`.
4. **Belongs to another team:** save as `other_team`, raise an alert, and show the participant the same message as a wrong answer.
5. **Belongs to this team, or static:** save it and try to add a solve.
6. **Solve already there:** return "already solved".
7. **Solve added:** add the points, and one negative entry per hint used.

## 7. Leaderboard

Score is the sum of a team's entries. Order: higher score first, then whoever's latest scoring solve came **earlier**, then team name.

For a frozen leaderboard, count only entries created before `freeze_at`. Teams still see their own real score.

With around 30 teams this is calculated on request and cached for 10 seconds. No separate score table is needed.

## 8. Keeping and deleting data

| Data | Keep for (proposal) |
|---|---|
| Copies and their data | Deleted within 7 days of the event closing |
| Gateway activity, IP addresses | 30 days after results are final |
| Accounts | Until deletion is requested, or after 24 months unused |
| Scores and results | Permanently; names removed on request |

Confirm these against local data protection rules before the first public event.

**Backups:** every 15 minutes while an event runs, daily otherwise, stored off the server and encrypted.
