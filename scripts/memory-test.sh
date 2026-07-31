#!/usr/bin/env bash
#
# Measures peak memory through a full cold-start game data update, in a container with a hard
# memory limit and no swap.
#
# This is the guard on the project's binding memory constraint: a full update, including all
# localization bundles, must complete in a 512MB container. Without a measurement anyone can
# repeat, a future change can silently reintroduce the out-of-memory failure and the figures in
# the README become folklore.
#
# How it measures:
#   * the image is built from a clean tree, the way CI builds it, so local game data files in
#     statCalcData/ can't sneak into the image and turn a full update into a no-op
#   * the container is started with --memory and --memory-swap set to the same value, so there is
#     no swap to hide the peak
#   * peak is read from the container's own cgroup (memory.peak), not from `docker stats`.
#     memory.peak is a kernel high-water mark, so a completed run reports the true peak no matter
#     how often this script looks at it
#   * the container's OOMKilled flag decides whether a failure was the OOM killer, as opposed to a
#     timeout or a startup error
#   * localization is measured separately as well as within the whole. Game data peaks first and
#     far higher, so it hides everything localization does; from the moment the service says it is
#     fetching localization, usage is sampled inside the container and the maximum reported, which
#     is how a change to localization fetching gets a number rather than a claim. That figure is
#     sampled rather than a kernel high-water mark, for the reason given where it is taken
#
# One caveat on the number it reports: reading the cgroup uses `docker exec`, which starts a shell
# inside the very cgroup being measured, so each sample charges a little memory against the same
# hard limit and is included in the high-water mark. It is a fraction of a megabyte against a
# budget with hundreds to spare, but it is not zero -- raise --poll when measuring close to the
# floor, where it could tip a run either way.
#
# Run `scripts/memory-test.sh --help` for usage, and see the "Memory usage" section of the README
# for the figures this produces.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# Defaults ------------------------------------------------------------------------------------
LIMIT="512m"
BUDGET=""            # defaults to LIMIT
SOURCE="comlink"
PORT="3223"
TIMEOUT="900"        # seconds to wait for the update to complete
POLL="2"             # seconds between cgroup samples
EXPECT="pass"        # pass | oom
IMAGE_NAME="swgoh-stats:memory-test"
CLIENT_URL_OPT="${CLIENT_URL:-}"
BUILD_FROM="head"    # head | working-tree
KEEP="false"
EXTRA_ENV=()
ENV_FILES=()
VOLUMES=()

CONTAINER_NAME="swgoh-stats-memory-test-$$"
LOG_FILE=""
POLL_LOG=""
CONTEXT_DIR=""

usage() {
  cat <<'EOF'
Usage: scripts/memory-test.sh [options]

Runs a full cold-start game data update in a memory-limited container and reports the peak memory
the container actually used, read from its own cgroup.

Options:
  --limit SIZE         Hard container memory limit, no swap. Default 512m.
                       Accepts 512m, 1g, or a plain byte count.
  --budget SIZE        Fail if the peak exceeds this, even though the container survived.
                       Default: the same as --limit.
  --source NAME        Which data source to measure: comlink (default), gamedata, or local.
                       comlink is today's default and is passed no extra configuration; any other
                       name is passed to the container as DATA_SOURCE=NAME. A source that reads
                       from disk also needs --volume to put that disk inside the container.
  --client-url URL     swgoh-comlink to fetch from. Defaults to $CLIENT_URL. Required for the
                       comlink source; there is deliberately no built-in address.
  --volume SPEC        Passed through to `docker run --volume`. Repeatable. Nothing is mounted by
                       default, so the container starts from the bundled zip and runs a full
                       update. Use this to supply the input a local source reads, e.g.
                       --volume /path/to/gamedata:/data:ro --env LOCAL_DATA_PATH=/data.
  --env KEY=VALUE      Extra environment for the container. Repeatable. Applied last, so it wins.
  --env-file PATH      Passed through to `docker run --env-file`. Repeatable.
  --expect pass|oom    What a successful invocation of this script looks like. Use --expect oom to
                       assert that a configuration still reproduces the failure. It only passes if
                       the update had started when the kill landed; a container killed before that
                       reports exit 5, because such a kill says nothing about the update.
                       Default pass.
  --timeout SECONDS    How long to wait for the update to finish. Default 900.
  --poll SECONDS       How often to sample the cgroup. Default 2. Each sample runs a shell inside
                       the container, so it costs a little of the memory being measured; raise it
                       when measuring close to the floor. Lower it when the localization figure is
                       what you are after: the phase lasts seconds, and its high-water mark is
                       reset when this notices the phase has begun.
  --port PORT          Host port to publish for the post-update checks. Default 3223.
  --image NAME         Tag to build. Default swgoh-stats:memory-test.
  --working-tree       Build from tracked files as they are in the working tree, rather than from
                       HEAD. Ignored and untracked files are still excluded, so a local
                       statCalcData/ never reaches the image. Use while iterating; the figures
                       quoted in the README come from HEAD builds.
  --keep               Leave the container running afterwards for inspection.
  -h, --help           This text.

Exit codes:
  0  the run met --expect
  1  the container was killed by the OOM killer (and --expect was not oom)
  2  the update completed but the peak exceeded --budget
  3  the update did not complete before --timeout
  4  the container exited or failed to start for a reason other than the OOM killer
  5  nothing was measured: the container came up but performed no game data update, or it died
     before the update started

Examples:
  # The default configuration in a 512MB container. This is expected to be OOM-killed.
  scripts/memory-test.sh --client-url http://comlink:3000 --expect oom

  # The same, with USE_ITEMS. This is expected to complete.
  scripts/memory-test.sh --client-url http://comlink:3000 --env USE_ITEMS=true

  # What localization costs on its own, all fourteen languages and then one. --limit is raised
  # above the budget so that game data, which is measured elsewhere, cannot end the run first.
  scripts/memory-test.sh --client-url http://comlink:3000 --env USE_ITEMS=true \
    --limit 1g --poll 1
  scripts/memory-test.sh --client-url http://comlink:3000 --env USE_ITEMS=true \
    --limit 1g --poll 1 --env LANGUAGES=eng_us
EOF
}

# Argument parsing ----------------------------------------------------------------------------
while [[ $# -gt 0 ]]; do
  case "$1" in
    --limit)        LIMIT="$2"; shift 2 ;;
    --budget)       BUDGET="$2"; shift 2 ;;
    --source)       SOURCE="$2"; shift 2 ;;
    --client-url)   CLIENT_URL_OPT="$2"; shift 2 ;;
    --volume)       VOLUMES+=("$2"); shift 2 ;;
    --env)          EXTRA_ENV+=("$2"); shift 2 ;;
    --env-file)     ENV_FILES+=("$2"); shift 2 ;;
    --expect)       EXPECT="$2"; shift 2 ;;
    --timeout)      TIMEOUT="$2"; shift 2 ;;
    --poll)         POLL="$2"; shift 2 ;;
    --port)         PORT="$2"; shift 2 ;;
    --image)        IMAGE_NAME="$2"; shift 2 ;;
    --working-tree) BUILD_FROM="working-tree"; shift ;;
    --keep)         KEEP="true"; shift ;;
    -h|--help)      usage; exit 0 ;;
    *) printf 'Unknown option: %s\n\n' "$1" >&2; usage >&2; exit 64 ;;
  esac
done

case "$EXPECT" in
  pass|oom) ;;
  *) printf 'Invalid --expect: %s (expected pass or oom)\n' "$EXPECT" >&2; exit 64 ;;
esac

# Helpers -------------------------------------------------------------------------------------
to_bytes() {
  # 512m -> 536870912. Accepts k/m/g suffixes in either case, or a plain byte count.
  local value="$1"
  local number="${value%[kKmMgGbB]}"
  local suffix="${value#"$number"}"

  if ! [[ "$number" =~ ^[0-9]+$ ]]; then
    printf 'Invalid size: %s\n' "$value" >&2
    exit 64
  fi

  case "$suffix" in
    k|K) echo $(( number * 1024 )) ;;
    m|M) echo $(( number * 1024 * 1024 )) ;;
    g|G) echo $(( number * 1024 * 1024 * 1024 )) ;;
    *)   echo "$number" ;;
  esac
}

as_mb() {
  awk -v bytes="$1" 'BEGIN { printf "%.1f", bytes / 1048576 }'
}

log_step() {
  printf '\n==> %s\n' "$1"
}

cleanup() {
  if [[ "$KEEP" == "true" ]]; then
    printf '\nContainer %s left running (--keep). Remove it with: docker rm -f %s\n' \
      "$CONTAINER_NAME" "$CONTAINER_NAME"
  else
    # -v because the Dockerfile declares VOLUME /app/statCalcData, so every run creates an
    # anonymous volume. Without it each invocation leaves one behind.
    docker rm -f -v "$CONTAINER_NAME" >/dev/null 2>&1 || true
  fi
  [[ -n "$CONTEXT_DIR" && -d "$CONTEXT_DIR" ]] && rm -rf "$CONTEXT_DIR"
  [[ -n "$POLL_LOG" && -f "$POLL_LOG" ]] && rm -f "$POLL_LOG"
  return 0
}
trap cleanup EXIT

LIMIT_BYTES="$(to_bytes "$LIMIT")"
BUDGET_BYTES="$(to_bytes "${BUDGET:-$LIMIT}")"

# Preflight -----------------------------------------------------------------------------------
if ! command -v docker >/dev/null 2>&1; then
  printf 'docker is not installed, and this harness has nothing to measure without it.\n' >&2
  exit 4
fi

if ! docker info >/dev/null 2>&1; then
  printf 'The docker daemon is not reachable. Start it and try again.\n' >&2
  exit 4
fi

# curl and node run the post-update checks. Missing, they would surface as "the data the update
# produced did not check out", which points at the service rather than at the host.
for tool in curl node; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    printf '%s is not installed, and the post-update data checks need it.\n' "$tool" >&2
    exit 4
  fi
done

if [[ "$SOURCE" == "comlink" && -z "$CLIENT_URL_OPT" && ${#ENV_FILES[@]} -eq 0 ]]; then
  cat >&2 <<'EOF'
No swgoh-comlink to measure against.

The comlink source needs one, and this harness deliberately has no address baked in. Pass
--client-url http://your-comlink:3000, export CLIENT_URL, or point --env-file at a file that
sets it.
EOF
  exit 4
fi

# Build ---------------------------------------------------------------------------------------
# A working tree that has run the service has game data in statCalcData/, and `COPY . .` in the
# Dockerfile would bake it into the image. The container would then find current data, skip the
# update, and report a peak that measures nothing. Building from a clean tree is what makes the
# cold start real.
COMMIT="$(git -C "$REPO_ROOT" rev-parse --short HEAD)"
CONTEXT_DIR="$(mktemp -d "${TMPDIR:-/tmp}/swgoh-stats-memory-test-context.XXXXXX")"

if [[ "$BUILD_FROM" == "working-tree" ]]; then
  log_step "Assembling a clean build context from tracked files in the working tree"
  FILE_LIST="$(mktemp "${TMPDIR:-/tmp}/swgoh-stats-memory-test-files.XXXXXX")"
  git -C "$REPO_ROOT" ls-files > "$FILE_LIST"
  tar -C "$REPO_ROOT" -cf - -T "$FILE_LIST" | tar -C "$CONTEXT_DIR" -xf -
  rm -f "$FILE_LIST"
  BUILD_DESCRIPTION="working tree (tracked files, based on $COMMIT)"
else
  log_step "Assembling a clean build context from HEAD ($COMMIT)"
  git -C "$REPO_ROOT" archive --format=tar HEAD | tar -xf - -C "$CONTEXT_DIR"
  BUILD_DESCRIPTION="HEAD ($COMMIT)"

  if [[ -n "$(git -C "$REPO_ROOT" status --porcelain --untracked-files=no)" ]]; then
    printf '\n  Note: the working tree has uncommitted changes to tracked files. They are NOT in\n'
    printf '  this image. Commit them, or re-run with --working-tree.\n'
  fi
fi

log_step "Building $IMAGE_NAME"
docker build -t "$IMAGE_NAME" "$CONTEXT_DIR"

# Run -----------------------------------------------------------------------------------------
RUN_ARGS=(
  --name "$CONTAINER_NAME"
  --detach
  --memory "$LIMIT"
  --memory-swap "$LIMIT"
  --publish "$PORT:$PORT"
  --env NODE_ENV=production
  --env "PORT=$PORT"
)

# Nothing is mounted unless --volume says so: the container must start from the bundled zip and run
# a full update, which is the memory-hungry path this harness exists to measure. A source that
# reads from disk is the exception, and supplies its input this way.
for volume in ${VOLUMES[@]+"${VOLUMES[@]}"}; do
  RUN_ARGS+=(--volume "$volume")
done

# comlink is the source the service uses when told nothing, so measuring it means passing nothing
# extra. Any other source is selected with DATA_SOURCE, which is how sources added later are
# reached without changing this harness.
if [[ "$SOURCE" != "comlink" ]]; then
  RUN_ARGS+=(--env "DATA_SOURCE=$SOURCE")
fi

if [[ -n "$CLIENT_URL_OPT" ]]; then
  RUN_ARGS+=(--env "CLIENT_URL=$CLIENT_URL_OPT")
fi

for file in ${ENV_FILES[@]+"${ENV_FILES[@]}"}; do
  RUN_ARGS+=(--env-file "$file")
done

for pair in ${EXTRA_ENV[@]+"${EXTRA_ENV[@]}"}; do
  RUN_ARGS+=(--env "$pair")
done

log_step "Running a cold start in a $(as_mb "$LIMIT_BYTES")MB container with no swap"
if ! docker run "${RUN_ARGS[@]}" "$IMAGE_NAME" >/dev/null; then
  # Without this, docker's own exit code escapes through `set -e` and none of the codes this
  # script documents apply. A host port already in use is the usual cause.
  printf '\nThe container could not be started; see the error above. A host port already in\n' >&2
  printf 'use is the usual cause -- pass --port with a free one.\n' >&2
  exit 4
fi

# Sample --------------------------------------------------------------------------------------
# memory.peak (cgroup v2) and memory.max_usage_in_bytes (cgroup v1) are kernel high-water marks,
# so reading either one at any point reports the true peak so far. The fallbacks are instantaneous
# usage, which really is sampling and will understate the peak; the report says which was used.
sample_cgroup() {
  docker exec "$CONTAINER_NAME" sh -c '
    for file in /sys/fs/cgroup/memory.peak \
                /sys/fs/cgroup/memory/memory.max_usage_in_bytes \
                /sys/fs/cgroup/memory.current \
                /sys/fs/cgroup/memory/memory.usage_in_bytes; do
      if [ -r "$file" ]; then printf "%s %s\n" "$file" "$(cat "$file")"; exit 0; fi
    done
    exit 1
  ' 2>/dev/null
}

# Localization is the second half of an update and the cheaper half, so the container's overall
# high-water mark says nothing about it: game data peaks first and higher, and hides it entirely.
# The kernel's mark cannot be reset at the phase boundary to expose it -- /sys/fs/cgroup is mounted
# read-only inside the container, and a reset is per-open-file-descriptor anyway, which does not
# survive a `docker exec` -- so the phase is sampled instead.
#
# One shell inside the container for the whole phase, reading memory.current with the `read`
# builtin so that no process is spawned per sample, keeping the maximum in a file for this script
# to collect when the update finishes. Two things follow from it being sampling:
#
#   * it understates a peak shorter than the sampling interval, so the figure is a floor
#   * the sampler itself is charged to the cgroup being measured, about a megabyte for the busybox
#     `sleep` between samples
#
# Both apply equally to any two runs being compared, which is what the number is for.
#
# What the phase started at is reported alongside its peak, because neither is the whole answer. A
# cgroup's usage does not fall back to nothing when game data is done with: freed heap is not
# returned to the kernel and the files written on the way are still in page cache, so a couple of
# hundred megabytes are already charged before localization asks for a single byte. The peak is
# what the container has to survive; the rise above the starting point is what localization itself
# cost, and how much of that rise the already-large heap absorbs varies from run to run.
LOCALIZATION_SAMPLE_INTERVAL="0.2"
LOCALIZATION_PEAK_PATH="/tmp/swgoh-stats-localization-peak"

start_localization_sampler() {
  docker exec -d "$CONTAINER_NAME" sh -c "
    for file in /sys/fs/cgroup/memory.current /sys/fs/cgroup/memory/memory.usage_in_bytes; do
      [ -r \"\$file\" ] || continue

      start=''
      max=0
      while read -r value < \"\$file\"; do
        [ -z \"\$start\" ] && start=\"\$value\"
        [ \"\$value\" -gt \"\$max\" ] && max=\"\$value\"
        printf '%s %s' \"\$start\" \"\$max\" > '$LOCALIZATION_PEAK_PATH'
        sleep $LOCALIZATION_SAMPLE_INTERVAL
      done
      exit 0
    done
    exit 1
  " >/dev/null 2>&1
}

read_localization_peak() {
  docker exec "$CONTAINER_NAME" sh -c "cat '$LOCALIZATION_PEAK_PATH' 2>/dev/null" 2>/dev/null
}

PEAK_BYTES=0
PEAK_FILE=""
OUTCOME=""
STARTED_AT="$(date +%s)"
POLL_LOG="$(mktemp "${TMPDIR:-/tmp}/swgoh-stats-memory-test-poll.XXXXXX")"

# The localization phase, tracked alongside the run as a whole.
LOCALIZATION_SEEN="false"
LOCALIZATION_MEASURED="false"
LOCALIZATION_PEAK_BYTES=0
LOCALIZATION_START_BYTES=0
LOCALIZATION_STARTED_AT=0
LOCALIZATION_ELAPSED=""

record_sample() {
  local reading="$1" value

  [[ -z "$reading" ]] && return 0
  value="${reading##* }"
  [[ "$value" =~ ^[0-9]+$ ]] || return 0

  (( value > PEAK_BYTES )) && PEAK_BYTES="$value"
  PEAK_FILE="${reading%% *}"
  return 0
}

while true; do
  record_sample "$(sample_cgroup || true)"

  state="$(docker inspect -f '{{.State.Status}} {{.State.ExitCode}} {{.State.OOMKilled}}' \
    "$CONTAINER_NAME" 2>/dev/null || echo 'gone 0 false')"
  status="$(echo "$state" | cut -d' ' -f1)"
  exit_code="$(echo "$state" | cut -d' ' -f2)"
  oom_killed="$(echo "$state" | cut -d' ' -f3)"

  if [[ "$status" != "running" ]]; then
    # OOMKilled is not always set on every runtime; 137 is SIGKILL, which under a hard memory
    # limit and no swap is the OOM killer.
    if [[ "$oom_killed" == "true" || "$exit_code" == "137" ]]; then
      OUTCOME="oom"
    else
      OUTCOME="exited"
    fi
    break
  fi

  # Written to a file rather than piped into grep. `grep -q` exits the moment it matches, and a
  # `docker logs` still writing when the pipe closes dies of SIGPIPE; under `set -o pipefail` that
  # failure becomes the pipeline's, so a completed update would read as still running and the
  # script would sit here until --timeout. The file has no such failure mode.
  docker logs "$CONTAINER_NAME" > "$POLL_LOG" 2>&1 || true

  # dataBuilder logs this before it fetches a single localization byte, so the mark is reset at the
  # start of the phase rather than part way through it. Up to one --poll interval of the phase has
  # already happened by the time this is noticed, which is why measuring localization wants a
  # smaller --poll than measuring a whole run does.
  if [[ "$LOCALIZATION_SEEN" == "false" ]] && grep -q 'Updating localization to version' "$POLL_LOG"; then
    LOCALIZATION_SEEN="true"
    LOCALIZATION_STARTED_AT="$(date +%s)"
    start_localization_sampler
  fi

  if grep -q 'Data updates complete!' "$POLL_LOG"; then
    # One last read now that the work is done: the high-water mark includes everything.
    record_sample "$(sample_cgroup || true)"

    if [[ "$LOCALIZATION_SEEN" == "true" ]]; then
      LOCALIZATION_ELAPSED=$(( $(date +%s) - LOCALIZATION_STARTED_AT ))
      sampled="$(read_localization_peak || true)"
      if [[ "$sampled" =~ ^[0-9]+\ [0-9]+$ ]]; then
        LOCALIZATION_START_BYTES="${sampled%% *}"
        LOCALIZATION_PEAK_BYTES="${sampled##* }"
        LOCALIZATION_MEASURED="true"
      fi
    fi

    OUTCOME="completed"
    break
  fi

  if (( $(date +%s) - STARTED_AT >= TIMEOUT )); then
    OUTCOME="timeout"
    break
  fi

  sleep "$POLL"
done

ELAPSED=$(( $(date +%s) - STARTED_AT ))
LOG_FILE="$(mktemp "${TMPDIR:-/tmp}/swgoh-stats-memory-test.XXXXXX")"
docker logs "$CONTAINER_NAME" > "$LOG_FILE" 2>&1 || true

# A container whose data was already current prints "Data updates complete!" without having
# fetched anything. That measures nothing, and must not be mistaken for a pass.
#
# The same guard applies to an OOM kill, and matters more: --expect oom is the run that is supposed
# to prove this rig detects the real fault, and "something got OOM-killed" is not that. A bad
# --limit, a startup crash under pressure, or an unrelated regression all kill the container before
# the update begins. dataBuilder logs "Updating game data to version" before it fetches anything,
# so its presence is what separates "the update was killed" from "the container was killed".
NO_UPDATE_DETAIL="the container performed no game data update, so nothing was measured"
if [[ "$OUTCOME" == "completed" || "$OUTCOME" == "oom" ]] \
  && ! grep -q 'Updating game data to version' "$LOG_FILE"; then
  if [[ "$OUTCOME" == "oom" ]]; then
    NO_UPDATE_DETAIL="the container was OOM-killed before the update started, not during it"
  fi
  OUTCOME="no-update"
fi

# Post-update checks --------------------------------------------------------------------------
# Folded in from the docker smoke scripts this harness replaces: prove the data the update
# produced is usable, not merely that the process survived.
SMOKE_RESULT="not run"

run_smoke_checks() {
  local body status
  body="$(mktemp "${TMPDIR:-/tmp}/swgoh-stats-memory-test-gamedata.XXXXXX")"

  if ! curl -fsS "http://localhost:${PORT}/gameData.json" -o "$body" 2>/dev/null; then
    rm -f "$body"
    SMOKE_RESULT="FAILED - /gameData.json was not served"
    return 1
  fi

  local summary
  if ! summary="$(node -e '
    const data = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const required = ["modSetData", "crTables", "gpTables", "gearData", "relicData", "unitData"];
    const missing = required.filter((key) => !data[key]);
    if (missing.length) {
      console.error(`gameData.json is missing: ${missing.join(", ")}`);
      process.exit(1);
    }
    const units = Object.keys(data.unitData).length;
    const gear = Object.keys(data.gearData).length;
    console.log(`${units} units, ${gear} gear`);
  ' "$body" 2>&1)"; then
    printf '%s\n' "$summary" >&2
    rm -f "$body"
    SMOKE_RESULT="FAILED - $summary"
    return 1
  fi
  rm -f "$body"

  status="$(curl -s -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' \
    -d '{}' "http://localhost:${PORT}/api/characters")"
  if [[ "$status" != "400" ]]; then
    SMOKE_RESULT="FAILED - /api/characters answered $status for an unsupported body, expected 400"
    return 1
  fi

  SMOKE_RESULT="ok - $summary, /api/characters rejects an unsupported body with 400"
  return 0
}

SMOKE_OK="true"
if [[ "$OUTCOME" == "completed" ]]; then
  log_step "Checking the data the update produced"
  run_smoke_checks || SMOKE_OK="false"
fi

# Report --------------------------------------------------------------------------------------
PEAK_MB="$(as_mb "$PEAK_BYTES")"
BUDGET_MB="$(as_mb "$BUDGET_BYTES")"
LIMIT_MB="$(as_mb "$LIMIT_BYTES")"

case "$PEAK_FILE" in
  */memory.peak|*/memory.max_usage_in_bytes)
    PEAK_METHOD="$PEAK_FILE (kernel high-water mark, read inside the container)" ;;
  '')
    PEAK_METHOD="unavailable - the container's cgroup could not be read" ;;
  *)
    PEAK_METHOD="$PEAK_FILE (instantaneous usage sampled every ${POLL}s - understates the peak)" ;;
esac

# How localization alone did, which the overall peak hides: game data peaks first and higher, so
# a change to how localization is fetched moves this number and not that one.
if [[ "$LOCALIZATION_MEASURED" == "true" && "$OUTCOME" == "completed" ]]; then
  LOCALIZATION_REPORT="$(as_mb "$LOCALIZATION_PEAK_BYTES") MB peak over ${LOCALIZATION_ELAPSED}s,"
  LOCALIZATION_REPORT="$LOCALIZATION_REPORT $(as_mb $(( LOCALIZATION_PEAK_BYTES - LOCALIZATION_START_BYTES ))) MB"
  LOCALIZATION_REPORT="$LOCALIZATION_REPORT above the $(as_mb "$LOCALIZATION_START_BYTES") MB the phase"
  LOCALIZATION_REPORT="$LOCALIZATION_REPORT started at (sampled every ${LOCALIZATION_SAMPLE_INTERVAL}s - a floor)"
elif [[ "$LOCALIZATION_SEEN" == "true" && "$OUTCOME" == "completed" ]]; then
  LOCALIZATION_REPORT="not measured - the container's cgroup could not be sampled"
elif [[ "$OUTCOME" == "completed" ]]; then
  LOCALIZATION_REPORT="not measured - this run updated no localization"
else
  LOCALIZATION_REPORT="not measured - the run did not complete"
fi

describe_env() {
  local described=""
  [[ "$SOURCE" != "comlink" ]] && described="DATA_SOURCE=$SOURCE"
  for pair in ${EXTRA_ENV[@]+"${EXTRA_ENV[@]}"}; do
    described="${described:+$described }$pair"
  done
  for file in ${ENV_FILES[@]+"${ENV_FILES[@]}"}; do
    described="${described:+$described }--env-file $file"
  done
  printf '%s' "${described:-none - the shipped defaults}"
}

# Decide the verdict.
VERDICT=""
EXIT_CODE=0
case "$OUTCOME" in
  completed)
    if [[ "$SMOKE_OK" != "true" ]]; then
      VERDICT="FAIL - the update completed but the data it produced did not check out"
      EXIT_CODE=4
    elif (( PEAK_BYTES > BUDGET_BYTES )); then
      VERDICT="FAIL - the update completed but peaked over the ${BUDGET_MB}MB budget"
      EXIT_CODE=2
    else
      VERDICT="PASS - a full update completed inside ${LIMIT_MB}MB"
    fi
    ;;
  oom)
    VERDICT="FAIL - the container was killed by the OOM killer part way through the update"
    EXIT_CODE=1
    ;;
  timeout)
    VERDICT="FAIL - the update was still running after ${TIMEOUT}s and did not complete"
    EXIT_CODE=3
    ;;
  exited)
    VERDICT="FAIL - the container exited with code ${exit_code} without being OOM-killed"
    EXIT_CODE=4
    ;;
  no-update)
    VERDICT="FAIL - $NO_UPDATE_DETAIL"
    EXIT_CODE=5
    ;;
esac

# --expect oom inverts the verdict: reproducing the failure is the point of that invocation.
if [[ "$EXPECT" == "oom" ]]; then
  if [[ "$OUTCOME" == "oom" ]]; then
    VERDICT="PASS - reproduced the expected OOM kill in ${LIMIT_MB}MB"
    EXIT_CODE=0
  elif [[ "$EXIT_CODE" == "0" ]]; then
    VERDICT="FAIL - expected the OOM killer, but the update completed"
    EXIT_CODE=1
  fi
fi

printf '\n'
printf '========================================================================\n'
printf ' %s\n' "$VERDICT"
printf '========================================================================\n'
printf ' peak memory   : %s MB' "$PEAK_MB"
if [[ "$OUTCOME" == "oom" ]]; then
  printf ' (last reading before the kill - a lower bound)'
else
  printf ' (%s%% of the %s MB budget)' \
    "$(awk -v p="$PEAK_BYTES" -v b="$BUDGET_BYTES" 'BEGIN { printf "%.0f", (p / b) * 100 }')" \
    "$BUDGET_MB"
fi
printf '\n'
printf ' read from     : %s\n' "$PEAK_METHOD"
printf ' localization  : %s\n' "$LOCALIZATION_REPORT"
printf ' limit         : %s MB, no swap\n' "$LIMIT_MB"
printf ' source        : %s\n' "$SOURCE"
printf ' configuration : %s\n' "$(describe_env)"
printf ' image         : %s built from %s\n' "$IMAGE_NAME" "$BUILD_DESCRIPTION"
printf ' elapsed       : %ss\n' "$ELAPSED"
printf ' data checks   : %s\n' "$SMOKE_RESULT"
printf ' container log : %s\n' "$LOG_FILE"
printf '========================================================================\n'

if (( EXIT_CODE != 0 )); then
  printf '\nLast lines of the container log:\n\n'
  tail -n 20 "$LOG_FILE" | sed 's/^/  /'
  printf '\n'
fi

exit "$EXIT_CODE"
