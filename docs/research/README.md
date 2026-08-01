# Research

Measurements and findings behind the configurable data sources added in 2.1.0. These are **records
of what was measured**, not design documents and not a specification — where one of them disagrees
with the code, the code is what ships and these say what was true when they were written.

They are kept because the numbers in `README.md` and `CHANGELOG.md` are otherwise unfalsifiable.
Every memory figure this project quotes comes from one of these, and each one says how it was
obtained and on what hardware, so a future change can be measured the same way rather than argued
about.

| File | What it establishes |
| --- | --- |
| [comlink-contract.md](comlink-contract.md) | What swgoh-comlink's API actually offers: that it cannot stream a response, that it *can* serve a single locale via a suffix on the bundle id, what the `items` parameter returns, and how the fetch modes compare on memory. |
| [gamedata-repo-contract.md](gamedata-repo-contract.md) | What `swgoh-utils/gamedata` publishes: the shape of its localization files, that its game data is a drop-in for the stat calculator, how change detection and conditional requests behave, and that streaming a brotli file beats reading it whole by roughly 3x. |
| [use-items-alpine-verification.md](use-items-alpine-verification.md) | That `USE_ITEMS=true` is the difference between a completed update and an OOM kill in a 512MB container, verified on the published `node:24-alpine` image rather than on a development host. |

## Two things to know before reading

**Hardware matters, and these files say which they used.** Figures taken on macOS are not comparable
with figures taken inside a container — the same configuration measured 486 MB on a development host
and 312.8 MB in a 512MB container, because Node sizes its heap against the cgroup limit and collects
harder under constraint. Each file states what it ran on. The figures in the project README are the
container ones.

**References to "ticket 05", "issue 03" and so on** point at the planning record this work was done
against, which is not tracked in this repository. They are left as written rather than edited out,
because the reasoning often turns on what a particular ticket had or had not settled at the time.
Read them as timestamps, not as links.

## Re-measuring

`npm run test:memory` runs a real update in a memory-limited container and reports the peak read
from the container's own cgroup. See *Memory usage* in the project README for the command behind
each row of its table, and for the reason a cold start no longer measures anything now that the
bundled data is current.
