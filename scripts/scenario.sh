#!/usr/bin/env bash
# Opens a pull request for a demo scenario, or reverts one that was merged.
#   scripts/scenario.sh <banner|broken-build|failing-check|bad-change> [--merge]
#   scripts/scenario.sh revert <broken-build|failing-check|bad-change>
# With --merge, the PR is merged immediately (squash), which triggers a release.
# `banner` is generated (a new message each time); the others apply scenarios/<name>.patch.
# Failure scenarios leave main broken once merged: revert them after the beat. The revert PR is
# marked [no release] so it doesn't start a release (it only restores what prod already runs).
# Works in a temporary git worktree, so your checkout (branch, uncommitted changes) is untouched.
# Merged branches are deleted by GitHub (the repo's "automatically delete head branches" setting).
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

usage() {
  echo "usage: $0 <scenario> [--merge] | $0 revert <scenario>" >&2
  echo "scenarios: banner $(cd scenarios && ls *.patch | sed 's/\.patch$//' | grep -v worker-bug | tr '\n' ' ')" >&2
  exit 2
}

mode=open
if [[ "${1:-}" == "revert" ]]; then mode=revert; shift; fi
name="${1:-}"
patch="scenarios/$name.patch"
[[ -n "$name" && "$name" != worker-bug ]] || usage
[[ "$name" == banner || -f "$patch" ]] || usage
merge="${2:-}"

git fetch -q origin main
# Patches and scenario notes come from this checkout; the change is made in a fresh worktree of main.
SRC="$ROOT"
WT="$(mktemp -d)"
branch=""
cleanup() {
  git -C "$SRC" worktree remove --force "$WT" >/dev/null 2>&1 || true
  rm -rf "$WT"
  # The pushed branch lives on (until merged; GitHub then deletes it). The local one isn't needed.
  [[ -z "$branch" ]] || git -C "$SRC" branch -q -D "$branch" >/dev/null 2>&1 || true
}
trap cleanup EXIT

if [[ "$mode" == revert ]]; then
  # The most recent merged PR for this scenario.
  read -r number merge_sha < <(gh pr list --state merged --limit 50 --json number,headRefName,mergeCommit \
    --jq "[.[] | select(.headRefName | startswith(\"scenario/$name-\"))][0] | \"\(.number) \(.mergeCommit.oid)\"")
  [[ -n "${merge_sha:-}" && "$merge_sha" != null ]] || { echo "No merged $name scenario PR found." >&2; exit 1; }
  branch="revert/$name-$(date +%Y%m%d-%H%M%S)"
  git worktree add -q -b "$branch" "$WT" origin/main
  cd "$WT"
  git revert --no-edit "$merge_sha" >/dev/null
  git commit -q --amend -m "Revert #$number ($name) [no release]"
  git push -q -u origin "$branch"
  url="$(gh pr create --base main --head "$branch" --title "$(git log -1 --format=%s)" \
    --body "Reverts #$number. Marked [no release]: production never kept this change, so there is nothing to release.")"
  gh pr merge "$url" --squash --subject "$(git log -1 --format=%s)"
  echo "Reverted #$number via $url"
  exit 0
fi

branch="scenario/$name-$(date +%Y%m%d-%H%M%S)"
git worktree add -q -b "$branch" "$WT" origin/main
cd "$WT"
if [[ "$name" == banner ]]; then
  # A fresh, visible message every time, so the scenario can be repeated.
  stamp="$(date -u +'%H:%M UTC')"
  printf "// Edit this message in a PR to see a visible change reach production.\nexport const BANNER = 'Hello from a PR merged at %s!';\n" "$stamp" > service/src/banner.ts
else
  git apply "$SRC/$patch"
fi
git add -A
git commit -q -m "$(sed -n 's/^# title: //p' "$SRC/scenarios/$name.md" 2>/dev/null || echo "Scenario: $name")"
git push -q -u origin "$branch"

body="$(sed '/^# title: /d' "$SRC/scenarios/$name.md" 2>/dev/null || echo "Prepared demo scenario \`$name\`.")"
url="$(gh pr create --base main --head "$branch" --title "$(git log -1 --format=%s)" --body "$body")"
echo "Opened $url"

if [[ "$merge" == "--merge" ]]; then
  gh pr merge "$url" --squash
  echo "Merged. The release workflow starts from the push to main."
fi
