#!/usr/bin/env bash
# Fails if any term from the local, untracked .generic-terms file appears in the repo.
# Matching is case-insensitive and word-bounded. One term per line; '#' starts a comment.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TERMS_FILE="${GENERIC_TERMS_FILE:-$ROOT/.generic-terms}"

if [[ ! -f "$TERMS_FILE" ]]; then
  if [[ -n "${CI:-}" && -z "${GENERIC_TERMS:-}" ]]; then
    echo "check-generic: no term list available in CI (set the GENERIC_TERMS secret); skipping." >&2
    exit 0
  fi
  if [[ -n "${GENERIC_TERMS:-}" ]]; then
    TERMS_FILE="$(mktemp)"
    trap 'rm -f "$TERMS_FILE"' EXIT
    printf '%s\n' "$GENERIC_TERMS" >"$TERMS_FILE"
  else
    echo "check-generic: $TERMS_FILE not found. Copy .generic-terms.example to .generic-terms and fill it in." >&2
    exit 2
  fi
fi

PATTERNS="$(mktemp)"
trap 'rm -f "$PATTERNS"' EXIT
sed -e 's/#.*//' -e 's/[[:space:]]*$//' -e 's/^[[:space:]]*//' "$TERMS_FILE" | grep -v '^$' >"$PATTERNS" || true

if [[ ! -s "$PATTERNS" ]]; then
  echo "check-generic: term list is empty." >&2
  exit 2
fi

cd "$ROOT"
if grep -rniwF -f "$PATTERNS" \
  --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=lib --exclude-dir=dist \
  --exclude-dir=.terraform \
  --exclude=package-lock.json --exclude=.terraform.lock.hcl \
  --exclude=.generic-terms --exclude=.generic-terms.example \
  . ; then
  echo
  echo "check-generic: FAILED - the lines above contain banned terms." >&2
  exit 1
fi
echo "check-generic: OK ($(wc -l <"$PATTERNS" | tr -d ' ') terms checked)"
