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

CONTAINER_NAME="swgoh-stats-memory-test-$$"
LOG_FILE=""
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
                       name is passed to the container as DATA_SOURCE=NAME.
  --client-url URL     swgoh-comlink to fetch from. Defaults to $CLIENT_URL. Required for the
                       comlink source; there is deliberately no built-in address.
  --env KEY=VALUE      Extra environment for the container. Repeatable. Applied last, so it wins.
  --env-file PATH      Passed through to `docker run --env-file`. Repeatable.
  --expect pass|oom    What a successful invocation of this script looks like. Use --expect oom to
                       assert that a configuration still reproduces the failure. Default pass.
  --timeout SECONDS    How long to wait for the update to finish. Default 900.
  --poll SECONDS       How often to sample the cgroup. Default 2.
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
  5  the container came up but performed no game data update, so nothing was measured

Examples:
  # The default configuration in a 512MB container. This is expected to be OOM-killed.
  scripts/memory-test.sh --client-url http://comlink:3000 --expect oom

  # The same, with USE_ITEMS. This is expected to complete.
  scripts/memory-test.sh --client-url http://comlink:3000 --env USE_ITEMS=true
EOF
}

# Argument parsing ----------------------------------------------------------------------------
while [[ $# -gt 0 ]]; do
  case "$1" in
    --limit)        LIMIT="$2"; shift 2 ;;
    --budget)       BUDGET="$2"; shift 2 ;;
    --source)       SOURCE="$2"; shift 2 ;;
    --client-url)   CLIENT_URL_OPT="$2"; shift 2 ;;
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
    docker rm -f "$CONTAINER_NAME" >/dev/null 2>&1 || true
  fi
  [[ -n "$CONTEXT_DIR" && -d "$CONTEXT_DIR" ]] && rm -rf "$CONTEXT_DIR"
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

# No volume is mounted: the container must start from the bundled zip and run a full update, which
# is the memory-hungry path this harness exists to measure.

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
docker run "${RUN_ARGS[@]}" "$IMAGE_NAME" >/dev/null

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

PEAK_BYTES=0
PEAK_FILE=""
OUTCOME=""
STARTED_AT="$(date +%s)"

while true; do
  reading="$(sample_cgroup || true)"
  if [[ -n "$reading" ]]; then
    file="${reading%% *}"
    value="${reading##* }"
    if [[ "$value" =~ ^[0-9]+$ ]] && (( value > PEAK_BYTES )); then
      PEAK_BYTES="$value"
    fi
    PEAK_FILE="$file"
  fi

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

  if docker logs "$CONTAINER_NAME" 2>&1 | grep -q 'Data updates complete!'; then
    # One last read now that the work is done: the high-water mark includes everything.
    reading="$(sample_cgroup || true)"
    if [[ -n "$reading" ]]; then
      value="${reading##* }"
      if [[ "$value" =~ ^[0-9]+$ ]] && (( value > PEAK_BYTES )); then
        PEAK_BYTES="$value"
      fi
      PEAK_FILE="${reading%% *}"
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
if [[ "$OUTCOME" == "completed" ]] && ! grep -q 'Updating game data to version' "$LOG_FILE"; then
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
    VERDICT="FAIL - the update did not complete within ${TIMEOUT}s (the container is still running)"
    EXIT_CODE=3
    ;;
  exited)
    VERDICT="FAIL - the container exited with code ${exit_code} without being OOM-killed"
    EXIT_CODE=4
    ;;
  no-update)
    VERDICT="FAIL - the container performed no game data update, so nothing was measured"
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
