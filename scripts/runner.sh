#!/usr/bin/env bash
# The self-hosted GitHub Actions runner that triggers releases (.github/workflows/release.yml).
# It runs on this machine because the Temporal server is local.
#   scripts/runner.sh setup    # download and register the runner (once)
#   scripts/runner.sh start    # foreground; run it only while presenting or rehearsing
#   scripts/runner.sh remove   # unregister and delete it
# The runner can only pick up jobs while `start` is running. Fork PRs need maintainer approval
# before any workflow runs (repo setting), so outside code can't reach this machine unreviewed.
set -euo pipefail
REPO="${RELEASE_REPO:-temporal-sa/temporal-demo-azure-release-pipeline}"
DIR="${RUNNER_DIR:-$HOME/.release-demo-runner}"
VERSION="2.338.2"

case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) PLATFORM=osx-arm64 ;;
  Darwin-x86_64) PLATFORM=osx-x64 ;;
  Linux-x86_64) PLATFORM=linux-x64 ;;
  Linux-aarch64) PLATFORM=linux-arm64 ;;
  *) echo "Unsupported platform" >&2; exit 1 ;;
esac

case "${1:-}" in
  setup)
    mkdir -p "$DIR" && cd "$DIR"
    if [ ! -x ./config.sh ]; then
      curl -fsSL -o runner.tgz "https://github.com/actions/runner/releases/download/v${VERSION}/actions-runner-${PLATFORM}-${VERSION}.tar.gz"
      tar xzf runner.tgz && rm runner.tgz
    fi
    token="$(gh api -X POST "repos/$REPO/actions/runners/registration-token" --jq .token)"
    ./config.sh --unattended --replace --url "https://github.com/$REPO" --token "$token" \
      --name "release-demo-$(hostname -s)" --labels release-demo --no-default-labels --work _work
    ;;
  start)
    cd "$DIR" && exec ./run.sh
    ;;
  remove)
    cd "$DIR"
    token="$(gh api -X POST "repos/$REPO/actions/runners/remove-token" --jq .token)"
    ./config.sh remove --token "$token"
    cd / && rm -rf "$DIR"
    ;;
  *)
    echo "usage: $0 setup|start|remove" >&2
    exit 2
    ;;
esac
