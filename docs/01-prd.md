# 01. Product Requirements

Status: draft for approval, 29 December 2026.

## 1. What we are building

A web security CTF made of two connected products:

- **The platform:** where people register, form teams, submit flags and see the leaderboard.
- **Nexus Freight:** a realistic courier company website with deliberate security flaws. This is what participants attack.

Every team opens the same Nexus address and sees the same site. Behind it, each team has its own private copy with its own data and flags.

**Why it exists:** to teach students web security through workshops, then let them compete, growing towards a national inter-university event.

**What makes it different:** participants test a believable company rather than work through a puzzle list, and the same application serves both the workshop and the competition.

## 2. Decisions

| Decision | Choice | Source |
|---|---|---|
| Team separation | Private copy per team behind one address | You |
| First target | Logistics company | You |
| Builder | You, with AI agents | You |
| Points | Fixed during an event | You |
| Flags | Dynamic, different for every team | You |
| First event | A workshop and a CTF; order and dates undecided | You |
| UI design | After this documentation | You |
| First event size | Up to 60 people | Heard on the call; please confirm |
| Platform | Custom-built, not CTFd | My reading, from your wish for custom admin panels and a unique UI |
| AI policy | Allowed and disclosed online; not allowed in supervised finals | My proposal |

## 3. Goals and limits

**Goals**

1. A newcomer enters Nexus and finds a first flag without help from an organiser.
2. No team can affect, see or score from another team's copy.
3. One organiser can run an event from the admin panel without a terminal.
4. The same release runs a workshop or a competition by changing settings only.
5. A second company can be added later without changing the platform.

**Not included now:** attack-and-defend, mobile apps, a no-code vulnerability builder, an AI mentor, payments, a permanent global leaderboard.

**This would be a failure even if everything ran:** students hunt for the text `NEXUS{` instead of understanding the flaw, or a result cannot be defended when someone disputes it.

## 4. Users

| Role | Can do |
|---|---|
| **Participant** | Join an event, form a team, enter Nexus, submit flags, take hints |
| **Captain** | Also manage the invite code and members before the event starts |
| **Helper** | See participants' progress and reset a team's copy |
| **Organiser** | Run events, correct scores, handle alerts |
| **Author** | Edit challenge text and hints, test challenges |
| **Owner** | Everything, including staff roles |

## 5. How it works for a participant

```mermaid
flowchart LR
  A[Register with event code] --> B[Create or join team]
  B --> C[Read the briefing and accept rules]
  C --> D[Click Enter Nexus]
  D --> E[Investigate the site]
  E --> F[Exploit a flaw]
  F --> G[Get the flag]
  G --> H[Submit on platform]
  H --> I[Points and leaderboard]
  I --> E
  H --> J[Explanation, when allowed]
```

## 6. Two event modes

| Setting | Workshop | Competition |
|---|---|---|
| Hints | Free | Cost points |
| Vulnerability type shown | Yes | Only after solving |
| Explanation | Straight after solving | After the event |
| Leaderboard | Optional | On, can be frozen near the end |
| Late joining | Allowed | Closed at start |

Each setting can be changed per event. The mode only fills in sensible starting values.

## 7. What is dynamic and what is fixed

| Dynamic | Fixed |
|---|---|
| Flags, different for every team and challenge | Points, once an event starts |
| Names, tracking numbers and records in each copy | Scoring and tie-break rules |
| Which challenges are switched on | Challenge version used by an event |
| Hints, announcements, event times | Past scores: corrected by adding an entry, never by editing |
| Which company an event uses | The difficulty rating method |

## 8. Features by phase

**P0** prove the idea, **P1** first event, **P2** full competition, **P3** learning and refinement, **P4** national.

| ID | Requirement | Phase |
|---|---|---|
| **Accounts and teams** | | |
| R1 | Register with name, email, password and an event join code | P1 |
| R2 | Create a team, or join by invite code; a solo player is a team of one | P1 |
| R3 | Team size limit set per event; membership locks when a competition starts | P1 |
| R4 | A staff member can issue a password reset link, so no email service is needed at first | P1 |
| R5 | University accounts, coordinators and entry limits | P4 |
| **Playing** | | |
| R6 | Challenge list with points, solved state and hints | P1 |
| R7 | "Enter Nexus" opens the team's copy, creating or waking it if needed | P0 |
| R8 | A team can reset its own copy; limited to once every five minutes | P1 |
| R9 | One flag box anywhere; the platform works out which challenge it belongs to | P1 |
| R10 | Up to ten attempts per minute per team | P1 |
| R11 | Another team's flag is rejected and raises an alert | P1 |
| R12 | Three hints per challenge | P1 |
| R13 | Explanation and fix for each solved challenge | P1 |
| **Scoring** | | |
| R14 | Score built only from recorded entries, and always recalculable | P1 |
| R15 | Leaderboard refreshes at least every 15 seconds | P1 |
| R16 | Leaderboard freeze and final publication | P2 |
| R17 | University ranking | P4 |
| **Nexus** | | |
| R18 | Eight beginner and intermediate challenges | P1 |
| R19 | Four advanced and expert challenges | P2 |
| R20 | Every challenge has a vulnerable and a fixed version, switchable per event | P1 |
| **Running events** | | |
| R21 | Admin panel (see document 05) | P1 |
| R22 | Pause and resume an event | P1 |
| R23 | Score correction with a written reason | P1 |
| R24 | Dispute queue and evidence export | P2 |
| R25 | Challenge refinement report: solve rate, time, hints used, common wrong answers | P3 |
| R26 | Fix-the-bug and code review challenges | P3 |
| R27 | Second company | P4 |

## 9. Quality targets

| Area | Target | How it is checked |
|---|---|---|
| Capacity | 60 participants, 30 copies at once, one 16 GB lab server | Only 5 copies measured so far. Measure 15 and 30 on the real server, then load test before the event |
| Copy memory | At most 300 MB typical, 384 MB hard limit | Measured in P0 with 5 copies: about 60 MB in use, up to 320 MB for a moment when 8 people sign in at once |
| Entering Nexus | Under 3 s if awake, under 15 s if new or asleep | Timed test. P0, the controller's start and wake times with 5 copies on a laptop: start about 1.2 s, wake about 0.9 s |
| Submitting a flag | Answer within 1 s | Load test |
| Recovery | Database backup every 15 minutes during events; restore rehearsed | Rehearsal |
| Accessibility | Platform usable by keyboard, readable contrast | Review during UI phase |
| Devices | Platform works on phones; attacking needs a laptop | Manual check |

The 30-copy limit is a planning figure. It means 60 people play in teams of two or more. **Sixty solo copies would not fit in 16 GB** if each used its 384 MB limit (22.5 GB), although ordinary use is far lower.

## 10. Success measures

- **Workshop:** at least 80% of participants find a first flag within 20 minutes.
- **Competition:** no score changed because of a platform fault.
- **Learning:** at least half of participants open an explanation afterwards.

These are starting targets of mine, to be adjusted after the first workshop.

## 11. Risks

| Risk | Response |
|---|---|
| A challenge has an unintended shortcut | Automatic solver, shortcut tests, outside playtest |
| Copies need more memory than expected | P0 found 5 copies well inside the limit. Measure 15 and 30 on the real server; lower the copy limit or rent more memory |
| National date arrives early | The plan marks what can be cut safely |
| Participants use AI to solve everything | Published policy; supervised finals; live explanation of solves |
| Hosting provider forbids vulnerable systems | Get written confirmation before renting. None of the providers checked clearly allows it (document 07) |
| One person holds all the knowledge | Runbooks, and a rehearsal with a second organiser |

## 12. Still open

None of these block Phase 0.

1. Date and order of the workshop and first CTF.
2. Product name and two web domains (document 02 explains why two).
3. Whether under-18s may take part, and which country's data rules apply.
4. Whether the first CTF is supervised in a room or online.
