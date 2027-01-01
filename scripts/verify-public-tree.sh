#!/bin/bash
# 导出公开树到临时目录，建单基线仓，按 CI 顺序跑门禁与扫描，逐步落日志，最后 ls 确认后删除临时目录。
#
#   bash scripts/verify-public-tree.sh [--ref HEAD] [--keep] [--logs <dir>]
#
#   --ref <rev>    导出哪个提交（默认 HEAD）
#   --keep         不删除临时目录（排查用）
#   --logs <dir>   把每步日志复制到 <dir>（必须在仓库外；默认复制到 $TMPDIR/ic-public-tree-logs/<短 SHA>）
#
# 不联网、不 push、不改远端。用开发树已安装的前端依赖代替 CI 的 npm ci。
# 可选：PRIVACY_DENYLIST=<仓库外文件> 让 privacy-scan 步骤额外加载本机 denylist。该变量只传给 privacy-scan 一步，
# 其余步骤一律不带 denylist。denylist 是否加载写进 00-denylist 日志。
# 每一步都不带 Agent 会话注入的变量（见 clear_session_env）。出错或被中断时也会删除临时目录，--keep 除外。
# 退出码：0 全绿；1 有一步失败（看 SUMMARY）；2 用法或环境错误。
set -u

DENY="${PRIVACY_DENYLIST:-}"
unset PRIVACY_DENYLIST

REPO=$(cd "$(dirname "$0")/.." && pwd -P)
REF=HEAD
KEEP=0
LOGS=""
while [ $# -gt 0 ]; do
  case "$1" in
    --ref) REF=$2; shift 2 ;;
    --keep) KEEP=1; shift ;;
    --logs) LOGS=$2; shift 2 ;;
    *) echo "usage: $0 [--ref HEAD] [--keep] [--logs <dir>]" >&2; exit 2 ;;
  esac
done

for bin in git node gitleaks; do
  command -v "$bin" > /dev/null 2>&1 || { echo "missing: $bin" >&2; exit 2; }
done
NM="$REPO/frontend/node_modules"
[ -d "$NM" ] || { echo "missing $NM (run npm ci --prefix frontend in the dev tree first)" >&2; exit 2; }
NM=$(cd "$NM" && pwd -P)

if [ -n "$DENY" ]; then
  [ -f "$DENY" ] || { echo "PRIVACY_DENYLIST=$DENY is not a file" >&2; exit 2; }
  DENY=$(cd "$(dirname "$DENY")" && pwd -P)/$(basename "$DENY")
  case "$DENY" in "$REPO"/*) echo "PRIVACY_DENYLIST must be outside the repo" >&2; exit 2 ;; esac
fi

SHA=$(git -C "$REPO" rev-parse --verify "$REF^{commit}") || exit 2
BASE="${TMPDIR:-/tmp}"
BASE="${BASE%/}"
WORK=$(mktemp -d "$BASE/ic-public-tree.XXXXXX") || exit 2
# Every way out removes $WORK unless --keep was given. The normal path below lists and deletes it first; this covers
# the rest. Bash runs a signal trap once the current step has ended, and Ctrl-C ends that step too.
remove_work() {
  [ "$KEEP" -eq 0 ] && [ -d "$WORK" ] || return 0
  cd "$BASE" && rm -rf "$WORK"
}
trap remove_work EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
TREE="$WORK/tree"
LOG="$WORK/logs"
mkdir -p "$LOG"
[ -n "$LOGS" ] || LOGS="$BASE/ic-public-tree-logs/${SHA:0:12}"
case "$(cd "$(dirname "$LOGS")" 2>/dev/null && pwd -P)/" in
  "$REPO"/*) echo "--logs must be outside the repo" >&2; rm -rf "$WORK"; exit 2 ;;
esac

SUMMARY="$LOG/SUMMARY.tsv"
printf 'step\texit\tseconds\tlog\n' > "$SUMMARY"
FAILED=0
N=0

# CI has none of the agent session's CLI paths or endpoints.
clear_session_env() { unset ${!CLAUDE@} ${!ANTHROPIC@} CODEX_PATH; }

# step <name> <command...>: run inside the export tree, full output to logs/NN-name.log.
step() {
  local name=$1; shift
  N=$((N + 1))
  local file
  file=$(printf '%02d-%s.log' "$N" "$name")
  local t0=$SECONDS
  echo "== [$N] $name: $*"
  {
    echo "\$ $*"
    (clear_session_env; cd "$TREE" && "$@")
  } > "$LOG/$file" 2>&1
  local rc=$?
  printf '%s\t%s\t%s\t%s\n' "$name" "$rc" "$((SECONDS - t0))" "$file" >> "$SUMMARY"
  echo "   exit=$rc ($((SECONDS - t0))s) -> $file"
  [ "$rc" -eq 0 ] || FAILED=$((FAILED + 1))
  return 0
}

# assert_absent <path...>: the internal files must not exist in the export.
assert_absent() {
  local bad=0
  for p in "$@"; do
    if [ -e "$p" ]; then echo "PRESENT $p"; bad=1; else echo "absent  $p"; fi
  done
  return $bad
}

# whitespace over the whole tree, no pathspec exclusions (an empty output is the pass condition).
whitespace() {
  local out
  out=$(git diff --check "$(git hash-object -t tree /dev/null)" HEAD)
  local rc=$?
  [ -z "$out" ] && echo "(no whitespace errors)" || echo "$out"
  return $rc
}

# Exercise every allowlist at its exact path, including excluded test fixtures. Only synthetic files enter the probe.
gitleaks_canary() {
  local files key out f rc=0 probe="$WORK/canary"
  mkdir "$probe" && cp .gitleaks.toml "$probe/" || return 1
  files=$(grep -oE "\(\^\|/\)[^']+\\\$" .gitleaks.toml | sed -E 's/^\(\^\|\/\)//; s/\$$//; s/\\\././g')
  # built from fragments so this script itself never matches; random-looking, not a real key
  key="apiKey: '""Zq8L""w2Xr5T""n7Mb4K""c9Vh3J""d6Pf1Gs0""'"
  for f in $files; do
    case "/$f/" in *"/../"*|//* ) echo "invalid allowlist path: $f"; return 1 ;; esac
    git -C "$REPO" cat-file -e "$SHA:$f" || { echo "allowlisted file missing: $f"; return 1; }
    mkdir -p "$probe/$(dirname "$f")" || return 1
    printf 'const canary = { %s }\n' "$key" > "$probe/$f" || return 1
  done
  out=$(cd "$probe" && gitleaks dir . --no-banner --redact -v 2>&1)
  for f in $files; do
    if printf '%s\n' "$out" | grep -q "^File: *$f\$"; then echo "caught  $f"; else echo "MISSED  $f"; rc=1; fi
  done
  [ -z "$(git status --porcelain --untracked-files=no)" ] || { echo "tree not restored"; rc=1; }
  return $rc
}

# privacy_scan: --all over the export; the denylist (if any) comes only from PRIVACY_DENYLIST captured above.
privacy_scan() {
  if [ -n "$DENY" ]; then PRIVACY_DENYLIST="$DENY" node scripts/privacy-scan.mjs --all
  else node scripts/privacy-scan.mjs --all; fi
}

echo "source $SHA -> $TREE"
cd "$WORK" || exit 2
# Record the denylist state without the path or any value (rule count only).
if [ -n "$DENY" ]; then
  DENY_STATE="PRIVACY_DENYLIST set (outside the repo), $(grep -cvE '^[[:space:]]*(#|$)' "$DENY") entries; passed to the privacy-scan step only"
else
  DENY_STATE="PRIVACY_DENYLIST not set; privacy-scan loads a denylist only if <tree>/.privacy-denylist or \$INFINITE_CODE_HOME/privacy-denylist exists"
fi
printf '%s\n' "$DENY_STATE" > "$LOG/00-denylist.log"
echo "denylist: $DENY_STATE"

N=$((N + 1))
node "$REPO/scripts/export-public-tree.mjs" "$TREE" --ref "$SHA" > "$LOG/01-export.log" 2>&1
rc=$?
printf 'export\t%s\t0\t01-export.log\n' "$rc" >> "$SUMMARY"
echo "== [1] export: exit=$rc"
if [ "$rc" -ne 0 ]; then cat "$LOG/01-export.log"; rm -rf "$WORK"; exit 1; fi

step git-init git -c init.defaultBranch=main init -q
step git-add git add -A
step git-commit git -c user.email=dev@invalid -c user.name=dev -c commit.gpgsign=false commit -q -m "infinite-code public baseline (from ${SHA:0:12})"
step git-log git log --format='%H %an <%ae> %s' --name-only -1 --stat=200
step manifest-verify node scripts/export-public-tree.mjs --verify . --repo "$REPO"
step blob-count /bin/sh -c 'echo "git ls-tree blobs: $(git ls-tree -r HEAD | grep -c " blob ")"; echo "find files: $(find . -path ./.git -prune -o -type f -print | wc -l | tr -d " ")"'
# site/ and the site-only tooling (#152) and the release tooling (#383) stay in the dev repo, like the internal files.
step internal-absent assert_absent evidence .local docs/evidence-redaction-report.md docs/oss-pre-public-audit.md docs/public-export.md .privacy-denylist site website test/site.test.mjs test/site-render.test.mjs scripts/site-assets.mjs scripts/site-assets.json .agents/skills/site-assets .agents/tools/site-perf-probe scripts/publish-public-release.mjs test/audit-c-publish-safety.test.mjs test/public-release-gate.test.mjs
step dev-tests-absent assert_absent test \
  scripts/run-tests.mjs scripts/run-with-temp.mjs scripts/test-affected.mjs scripts/test-areas.mjs \
  scripts/test-tiers.mjs scripts/test-tracks.mjs scripts/test-cache.mjs scripts/test-cache-trace.mjs \
  scripts/test-graph.mjs scripts/test-profile.mjs scripts/test-profile-reporter.mjs \
  scripts/test-gate-progress-reporter.mjs scripts/mutate-runner.mjs scripts/export-fixture.mjs \
  scripts/audit-i18n-shared-keys.mjs
# .github/workflows/ci.yml order, using the preinstalled dependencies for this offline check.
step node-version node --version
step syntax-check node --check main.mjs
step link-node-modules ln -s "$NM" frontend/node_modules
step build node frontend/build.mjs
step gitleaks-dir gitleaks dir . --no-banner --redact -v
step gitleaks-git gitleaks git . --no-banner --redact -v
step gitleaks-canary gitleaks_canary
step whitespace whitespace
step privacy-scan privacy_scan
step privacy-scan-shape-only node scripts/privacy-scan.mjs --all --no-denylist
step git-status git status --short --untracked-files=all

echo
column -t -s "$(printf '\t')" "$SUMMARY"

mkdir -p "$LOGS" && cp "$LOG"/* "$LOGS"/ && echo "logs copied to $LOGS"

if [ "$KEEP" -eq 1 ]; then
  echo "kept $WORK"
else
  cd "$BASE" || exit 2
  echo "-- ls before delete: $WORK"
  ls -la "$WORK"
  ls "$TREE" | head -40
  case "$WORK" in
    "$BASE"/ic-public-tree.*) rm -rf "$WORK" ;;
    *) echo "refusing to delete unexpected path $WORK" >&2; exit 2 ;;
  esac
  ls -d "$WORK" 2> /dev/null && echo "STILL PRESENT $WORK" || echo "deleted $WORK"
fi

if [ "$FAILED" -ne 0 ]; then echo "RESULT: $FAILED step(s) failed"; exit 1; fi
echo "RESULT: all steps passed"
