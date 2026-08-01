# Verification: `USE_ITEMS` on the production Node 24 Alpine image

Measured 2026-07-31, following up the comlink figures in
[comlink-contract.md](comlink-contract.md), which were taken on macOS under Node v26.5.0 with a
4192 MB heap limit and flagged that the production image would behave differently. It does —
favourably.

## Setup

- Image built from branch `feature/use-items` (commit `39bb490`) using the repo's own `Dockerfile`
  — `node:24-alpine`, resolved to **Node v24.18.1**. `getGameDataWithItems` confirmed present on
  the installed stub inside the image.
- `docker run --memory=<limit> --memory-swap=<limit>` — a hard ceiling with **no swap**.
- `CLIENT_URL=http://192.168.1.145:3200` (live comlink), HMAC disabled.
- Cold start: the worktree's `statCalcData/` is empty because `statCalcData/.gitignore` ignores
  `*.json`, so the container falls back to the bundled `statCalcData.zip` (game `0.38.1`) and then
  runs a **full update** to `0.40.2` plus all 14 languages. This is the realistic worst case and
  the exact path that OOMs in production.
- Peak read from the container's own cgroup (`/sys/fs/cgroup/memory.peak`), not `docker stats`.

## Results

| Run | Limit | Outcome | OOMKilled | Peak |
| --- | --- | --- | --- | --- |
| **Control — defaults, no `USE_ITEMS`** | 512 MB | **killed during game-data fetch** | **true** (exit 137) | 351.5 MB sampled before death |
| **`USE_ITEMS=true`** | 512 MB | **update completed** | false (exit 0) | **312.8 MB** |
| `USE_ITEMS=true` | 384 MB | update completed | false (exit 0) | 315.6 MB |
| `USE_ITEMS=true` | 320 MB | killed | true (exit 137) | 217.9 MB before death |
| `USE_ITEMS=true` | 256 MB | killed | true (exit 137) | 124.4 MB before death |

**The control reproduces the production failure exactly** — OOM-killed at 512 MB with the log
stopping at `Fetching game data without using segments parameter`. That confirms the rig detects
the real fault rather than merely passing.

**`USE_ITEMS` fixes it.** Peak is a stable ~313–316 MB regardless of the ceiling, leaving **~199 MB
of headroom (39%) at 512 MB**. The floor sits between 320 and 384 MB.

Peak is markedly lower than the 486.4 MB measured on macOS, because Node sizes its heap against
the cgroup limit and collects more aggressively under a constrained container. Steady state after
the update settles at ~211 MB.

## Functional verification

Against a running container after a completed `USE_ITEMS` update:

- `gameData.json` — no missing keys; **410 unitData**, **513 gearData**, **12 `_mastery` tables**,
  **340 characters with `masteryModifierID`**. These match the `swgoh-utils/gamedata` figures in
  [gamedata-repo-contract.md](gamedata-repo-contract.md) exactly, independently confirming that
  the `items` bitmask returns everything `buildData()` needs.
- `GET /api/characters/JEDIKNIGHTLUKE` — 200, 25 final stats, plausible values.
- `GET /api/ships/CAPITALCHIMAERA` — 200.
- `eng_us.json` — 59 keys, consistent with the 59/62 match found by tickets 02 and 08.

## The defect this made visible

`GET /api/characters/JEDIKNIGHTLUKE` returns:

```json
{"4": 1978, "Health": 82172, "Strength": 3569, "Agility": 2199, "Speed": 112, ...}
```

**Stat id 4 renders as the literal string `"4"` instead of `"Tactics"`**, because
`statEnumMap.json` still names `UnitStat_Intelligence` and both comlink and the gamedata repo now
publish `UnitStat_Intelligence_TU7`. `eng_us.json` has no entry for id 4, so the calculator falls
back to the bare id.

This is **live in production today**, independent of anything in this effort — one named stat is
emitting as a number in every `/api` response. It raises the priority of
ticket 09 from a fidelity question to a visible
output defect, and it makes that ticket's question 1 sharper: fixing id 4 *changes* `/api` output,
but the current output is already wrong.

## Recommendation

`feature/use-items` is a complete, verified fix for the reported OOM and is independent of every
open decision on the map. It is a candidate to merge and release ahead of the spec rather than
waiting for it — see ticket 05 question 5b for the one decision
it still needs (whether `USE_ITEMS` defaults on, and the minimum comlink version it implies).

## Reproducing

`scripts/` already contains `test-docker.sh` and `test-docker-with-items.sh`, neither of which
sets a memory limit — the whole point of this test — and both of which point `CLIENT_URL` at a
stale `192.168.68.74`. The harness used here is
`docker-mem-test.sh` in the session scratchpad; it should be folded into `scripts/` if this
verification is to be repeatable.
