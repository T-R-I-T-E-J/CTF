# 02. Architecture

## 1. The main idea

**Nexus copies are treated as already hacked.** Everything important lives where a hacked copy cannot reach it.

| Part | Job | Trusted? |
|---|---|---|
| **Platform** | Accounts, teams, scores, flags, admin | Yes |
| **Controller** | Creates, resets and stops team copies | Yes |
| **Gateway** | Sends each team to its own copy | Yes |
| **Nexus copy** | The website being attacked, one per team | **No** |

## 2. System overview

```mermaid
flowchart TB
  P([Participant])
  O([Organiser])
  subgraph PS["Platform server (trusted)"]
    WEB["Platform<br/>Next.js"]
    DB[("PostgreSQL")]
  end
  subgraph LS["Lab server"]
    GW["Gateway"]
    CT["Controller"]
    subgraph TC["Team copies (untrusted, no network)"]
      A["Nexus copy<br/>Team A"]
      B["Nexus copy<br/>Team B"]
    end
  end
  P -->|"register, submit flags"| WEB
  O -->|"admin panel"| WEB
  WEB --> DB
  P -->|"attack Nexus"| GW
  GW -->|"team A only"| A
  GW -->|"team B only"| B
  WEB -->|"create, reset, status"| CT
  CT -->|"manages"| TC
```

**Direction rule:** the platform calls the lab. The lab never calls the platform. A compromised lab therefore has no route to scores or accounts.

## 3. Technology

| Part | Choice | Reason |
|---|---|---|
| Platform | Next.js, TypeScript, PostgreSQL | One codebase for site, admin and server logic |
| Gateway, controller | Node.js, TypeScript | Shares language and types with the platform |
| Nexus | Python, Flask, SQLite | Realistic flaws are easy to build, and it uses little memory. Being a separate language also keeps vulnerable code out of trusted code |
| Copies | Docker | Mature, simple, enough for one or two servers |
| Repository | One repository | AI agents can see the contracts between parts |

Use current stable versions when each part begins, and check the official documentation of the installed version rather than relying on memory.

**Left out on purpose:** Kubernetes, Redis, message queues, WebSockets. Nothing at this size needs them.

## 4. Modules

```mermaid
flowchart LR
  subgraph Platform
    AU[Accounts] --> TM[Teams]
    TM --> EV[Events]
    CH[Challenge catalogue] --> EV
    EV --> FL[Flags]
    FL --> SB[Submissions]
    SB --> SC[Score ledger]
    SC --> LB[Leaderboard]
    EV --> LAB[Lab client]
    AD[Admin panel] --> EV
    AD --> CH
    AD --> SC
    AD --> AL[Alerts and audit]
    SB --> AL
  end
  LAB --> CTRL[Controller]
  subgraph Nexus
    PUB[Public site] ~~~ MER[Merchant portal]
    MER ~~~ SUP[Support desk]
    SUP ~~~ OPS[Operations console]
  end
  CTRL --> Nexus
```

Each platform module owns its tables. Other modules use its functions and do not write to its tables directly. Only **Submissions** and **Admin corrections** may add score entries.

```
repo/
  apps/platform/       Next.js site and admin
  apps/gateway/        team routing
  apps/controller/     copy management
  packages/contracts/  shared types: entry pass, controller API, app manifest
  targets/nexus/       the vulnerable company
    app/               Flask code
    challenges/C01…/   description, solver, shortcut tests
  infra/               server setup, backups
  docs/
```

## 5. Linking the platform to Nexus

```mermaid
sequenceDiagram
  actor U as Participant
  participant P as Platform
  participant C as Controller
  participant G as Gateway
  participant N as Team copy
  U->>P: Enter Nexus
  P->>P: Check event running and team membership
  P->>C: Ensure copy (team, release, switches, flags)
  C->>N: Create or wake, and wait until it is healthy
  C-->>P: Copy ID and state
  P-->>U: Auto-submitting form with signed entry pass
  U->>G: POST pass
  G->>G: Check signature, expiry, not used before
  G-->>U: Session cookie and redirect (303) to the home page
  U->>G: Open Nexus home page
  opt Browser held the new cookie back
    G-->>U: Page 401 that loads the home page once more
    U->>G: Open Nexus home page, now with the cookie
  end
  G->>N: Forward, without the gateway cookie
  N-->>U: Nexus Freight
```

**Entry pass:** contains the pass ID, event, team, user, copy ID and expiry (60 seconds). The platform signs it with a private key; the gateway holds only the public key, so a stolen gateway cannot create passes. It travels in a form body, never in a web address.

**Waiting happens on the platform.** The platform sends the pass only when the controller says that the copy is ready, so the gateway has no loading page. `/__gate/ready` says only whether the gateway itself works, not whether a copy does.

**Two identities that never mix**

| Identity | Example | Checked by |
|---|---|---|
| Real team | Team Falcon | Gateway |
| Fictional character | A merchant or support agent | Nexus, and allowed to be stolen |

**Gateway rules**

- Cookie: `__Host-gate`, `HttpOnly`, `Secure`, `SameSite=Strict`. After arriving from the platform's domain, a browser may hold back this new cookie on the first visit. The gateway then answers with a 401 page that loads the home page once more by itself, and this time the browser sends the cookie.
- Remove that cookie before forwarding, and refuse any attempt by Nexus to set a cookie with that name.
- Keep `/__gate/` for itself.
- Ignore any team, copy or forwarding header sent by the browser.
- Limit each team to 20 requests a second, with short bursts of 60. Publish this in the rules.
- Phase 1: refuse access when the event is not running. The controller passes on pauses.

## 6. Two domains

The platform and Nexus need **two separately registered domains**, not two subdomains. Nexus is vulnerable on purpose. On a shared parent domain, a hacked site could interfere with platform cookies.

| Use | Example only |
|---|---|
| Platform | `your-ctf-name.tld` |
| Nexus | `nexus-freight-lab.tld` |

## 7. Inside a team copy

How Nexus works inside, and where its flags are, is not published.

**Each copy has its own user numbers.** The controller gives every copy a block of 16 user and group numbers that no other copy has, and keeps it until the copy is removed. Linux counts some limits, such as watched files and waiting signals, per user number for the whole server, not per container. In Phase 0, while all copies used the same numbers, one hacked copy could use up such a limit and stop every team's website. The numbers start at 2,000,000,000 and are enough for 4,096 copies, so Docker's `userns-remap` must stay off.

**How a copy receives its flags.** The controller sends the start-up settings, including flags, through the container's standard input. The start-up program gives each process only its own part. Nothing is placed in environment variables or a settings file. The settings are sent again every time a copy starts, so the platform repeats them whenever a team enters.

**A changed flag needs a reset.** The controller replaces a copy by itself when its image, switches or seed change, but it does not notice changed flags: it leaves them out of the comparison on purpose, because the result is visible in Docker. So a running copy keeps its old flags, even when the team enters again. After changing a flag, reset the copy. Phase 1 adds a flag version, which is not secret, so that the controller notices the change (document 06).

**Why no network?** Copies use Docker's `none` network. The gateway reaches each one through a private socket file instead of a network address. This blocks outbound attacks and team-to-team access by construction, rather than by firewall rules that can be mistyped.

> **Already tested on a small scale** (document 07): socket routing, blocked outbound access, without Docker.
>
> **Proven in Phase 0:** the same inside Docker, with each copy mounting only its own folder of a shared socket volume (`volume-subpath`, Engine 26 or later; the controller creates the folder first). A copy, measured with 5 copies, used about 60 MB in use and up to 320 MB for a moment when 8 people signed in at once. The fallback of one Docker network per team is not needed.

## 8. Life of a copy

```mermaid
stateDiagram-v2
  [*] --> Creating: first entry
  Creating --> Ready
  Creating --> Failed
  Failed --> Creating: retry
  Ready --> Asleep: idle 30 min
  Asleep --> Ready: team returns
  Ready --> Resetting: reset
  Asleep --> Resetting: reset
  Resetting --> Ready
  Resetting --> Failed
  Ready --> Deleted: event closed
  Asleep --> Deleted: event closed
  Failed --> Deleted
  Deleted --> [*]
```

- **Asleep** means the container is stopped, which frees its memory. Its data stays on disk.
- **Reset** wipes data and restores the starting state. **Flags stay the same**, so a flag found just before a reset still counts.
- When all 30 places are in use, the copy idle longest (at least 10 minutes) is put to sleep. If none qualifies, the team sees a clear waiting message and the organiser is alerted.
- Before an event, organisers can prepare all copies in advance to avoid a rush.

## 9. Controller API

Reachable only from the platform over a private encrypted link, with each request authenticated. Never exposed to the internet or to copies.

| Call | Purpose |
|---|---|
| `PUT /copies/{id}` | Ensure a copy exists: team, event, release, switches, seed, flags. Safe to repeat |
| `POST /copies/{id}/reset` | Wipe and restore |
| `POST /copies/{id}/sleep` | Stop |
| `DELETE /copies/{id}` | Remove with its data |
| `GET /copies` | State. **Phase 1:** last activity and memory |
| `PUT /events/{id}/access` | **Phase 1, does not exist yet.** Open or close the gateway for an event |
| `GET /activity?after=` | **Phase 1, does not exist yet.** Request summaries for alerts and disputes |
| `GET /health` | Whether the controller and Docker answer. **Phase 1:** capacity and faults |

The controller can control Docker, which amounts to full control of the lab server. The gateway, which faces the internet, therefore runs separately and has no Docker access.

## 10. Data flow

```mermaid
flowchart LR
  U([Participant])
  subgraph T1["Trusted: platform"]
    F1[Create flags]
    F2[Check submission]
    F3[Add score entry]
    F4[Build leaderboard]
    K[/"Secret flag key"/]
    D1[("Platform database")]
  end
  subgraph T2["Trusted: lab control"]
    C1[Controller]
    G1[Gateway]
  end
  subgraph T3["Untrusted: team copy"]
    N1[Nexus]
    N2[("Team data and flags")]
  end
  K --> F1
  F1 -->|"fingerprints"| D1
  F1 -->|"this team's flags only"| C1
  C1 --> N2
  U -->|"attacks"| G1 --> N1
  N1 --> N2
  N1 -->|"flag, after exploit"| U
  U -->|"flag"| F2
  D1 --> F2
  F2 -->|"correct"| F3 --> D1
  D1 --> F4 --> U
```

| Data | Lives in | Never goes to |
|---|---|---|
| Passwords (hashed), emails | Platform database | Lab |
| Secret flag key | Platform server settings | Database, lab, logs |
| A team's flags | That team's copy; the controller while creating it | Other copies, logs |
| Scores | Platform database | Lab |
| Nexus records | Team copy; entirely fictional | Platform |

## 11. Servers

| | Recommended | Lowest cost |
|---|---|---|
| Platform | Own small server, 4 GB RAM | Same server as the lab |
| Lab | 16 GB RAM, 4 or more CPU cores, 80 GB disk | 16 GB total |
| Suitable for | Any ranked competition | Workshops |

**Why two servers for a competition:** if someone breaks out of a container on a single server, they reach scores and accounts too. Both layouts run the same software, so you can start with one.

Planned memory use on the lab server:

| Item | RAM |
|---|---:|
| System and Docker | 1.0 GB |
| Gateway and controller | 0.5 GB |
| 30 copies at their 384 MB limit | 11.25 GB |
| Helper processes at their limit | 1.0 GB |
| **Used** | **13.75 GB** |
| Platform and database, if on the same server | 1.5 GB |
| **Remaining on 16 GB** | **2.25 GB, or 0.75 GB combined** |

Plan with the limit, because a hacked copy may use all of it. Phase 0 measured 57 MB per copy at most under light use (1.7 GB for 30), but only with 5 copies on a laptop; the other rows are still estimates. At their limits 30 copies may also use 15 processor cores. Both points must be checked with 15 and 30 copies on the real server.

**Growing:** for the national event, add lab servers. The platform records which server holds each copy, so a team always returns to the right one. Each server runs its own gateway.

## 12. When things fail

| Failure | Result | Response |
|---|---|---|
| One copy crashes | One team affected | It stays `failed`. It starts again when someone of the team enters again, or with a reset. Nothing restarts it by itself |
| Controller down | Running copies keep working; none can be created | Alert; restart |
| Gateway down | Nobody can reach Nexus; submissions still work | Restart; participants re-enter; extend time |
| Platform down | No submissions; copies keep running | Restart or restore; extend time |
| Lab server lost | Scores safe; Nexus progress lost | Rebuild; copies are recreated with the same flags |

## 13. Adding another company

A company is a package with a **manifest**: name, version, entry process, memory need, challenge list, and what each challenge depends on. The platform reads only the manifest and never contains the word "Nexus" in its logic. Any company must:

1. accept its switches, seed and flags at start-up;
2. serve its site through a socket;
3. report healthy when ready;
4. ship a solver and shortcut tests for each challenge.
