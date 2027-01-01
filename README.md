# Nexus CTF

A training platform for learning web security. Every team attacks its own private copy of a small company website, all behind one web address, and each team has different flags.

**This is the public part of the project.** The website that players attack, the solutions and the isolation tests are kept private, because students will play these challenges. So this repository cannot run a game by itself: `./dev up` needs the private folder `targets/nexus`.

This is an early version: the platform parts from the first two phases.

## What is here

| Folder | What it does |
|---|---|
| `apps/controller` | Creates, resets, stops and removes each team's copy. The only part with access to Docker |
| `apps/gateway` | Checks signed entry passes and sends each player to their own team's copy |
| `apps/dev-platform` | A simple development page with two fixed teams. It will be replaced |
| `packages/core` | Flags, entry passes and scoring |
| `packages/contracts` | The formats that the parts share |
| `docs` | Requirements, architecture, database and platform specification |

Some documents are private too, so a few references in `docs` lead nowhere, for example "document 05".

## Test

You need Docker 26 or later and Bash (Linux, Ubuntu inside Windows, or Git Bash).

```
./dev npm test            the unit tests
./dev npm run typecheck   types
```

## Safety

- The development page has no sign-in. Never put it on the internet.
- If you know a solution, please do not post it in an issue or a pull request.
- Attack only systems that you have permission to test.
