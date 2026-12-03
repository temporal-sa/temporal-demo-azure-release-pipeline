#!/usr/bin/env bash
# Opens a pull request that applies a prepared scenario patch to main.
#   scripts/scenario.sh <banner|broken-build|failing-check|bad-change|worker-bug> [--merge]
# With --merge, the PR is merged immediately (squash), which triggers a release.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

name="${1:-}"
patch="scenarios/$name.patch"
if [[ -z "$name" || ! -f "$patch" ]]; then
  echo "usage: $0 <scenario> [--merge]" >&2
  echo "scenarios: $(cd scenarios && ls *.patch | sed 's/\.patch$//' | tr '\n' ' ')" >&2
  exit 2
fi
merge="${2:-}"

if ! git diff --quiet || ! git diff --cached --quiet; then
  echo "scenario: working tree has uncommitted changes; commit or stash them first." >&2
  exit 2
fi

start_ref="$(git rev-parse --abbrev-ref HEAD)"
branch="scenario/$name-$(date +%Y%m%d-%H%M%S)"
git fetch -q origin main
git switch -q -c "$branch" origin/main
trap 'git switch -q "$start_ref"' EXIT

git apply "$patch"
git add -A
git commit -q -m "$(sed -n 's/^# title: //p' "scenarios/$name.md" 2>/dev/null || echo "Scenario: $name")"
git push -q -u origin "$branch"

body="$(sed '/^# title: /d' "scenarios/$name.md" 2>/dev/null || echo "Prepared demo scenario \`$name\`.")"
url="$(gh pr create --base main --head "$branch" --title "$(git log -1 --format=%s)" --body "$body")"
echo "Opened $url"

if [[ "$merge" == "--merge" ]]; then
  gh pr merge "$url" --squash --delete-branch
  echo "Merged. The release workflow starts from the push to main."
fi
