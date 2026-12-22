#!/usr/bin/env bash
# Builds and binds the AIKitLLC/agents fork checkout (CF_AGENTS_FORK_DIR) for self-dogfooding.
# Supports drift detection, gen N -> N+1 rebuild/re-run, and live rul-codegraph MCP checks.
#
# Usage:
#   scripts/link-fork-cf-agents.sh --mode <detect-drift|selfcheck|rebuild-and-rerun|codegraph-improve> \
#     [--fork-dir <path>] [--manifest-out <path>] [--receipt-out <path>] [--build-fork]
#
# Copyright 2026 AI Kit LLC. Licensed under the Apache License, Version 2.0.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MODE="selfcheck"
FORK_DIR="${CF_AGENTS_FORK_DIR:-}"
MANIFEST_OUT=""
RECEIPT_OUT=""
BUILD_FORK=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --mode) MODE="${2:-}"; shift 2 ;;
    --fork-dir) FORK_DIR="${2:-}"; shift 2 ;;
    --manifest-out) MANIFEST_OUT="${2:-}"; shift 2 ;;
    --receipt-out) RECEIPT_OUT="${2:-}"; shift 2 ;;
    --build-fork) BUILD_FORK=1; shift ;;
    -h|--help) sed -n '2,8p' "$0"; exit 0 ;;
    *) echo "ERROR: unknown argument '$1'" >&2; exit 2 ;;
  esac
done

case "${MODE}" in
  detect-drift|selfcheck|rebuild-and-rerun|codegraph-improve) ;;
  *) echo "ERROR: invalid --mode '${MODE}'" >&2; exit 2 ;;
esac

if [[ "${BUILD_FORK}" == "1" && -n "${FORK_DIR}" && -d "${FORK_DIR}" ]]; then
  echo "Building cloudflare/agents fork at ${FORK_DIR}..."
  pnpm -C "${FORK_DIR}" --filter agents build
fi

EXTRA_ARGS=(--mode "${MODE}")
if [[ -n "${FORK_DIR}" ]]; then
  EXTRA_ARGS+=(--fork-dir "${FORK_DIR}")
fi
if [[ -n "${MANIFEST_OUT}" ]]; then
  EXTRA_ARGS+=(--manifest-out "${MANIFEST_OUT}")
fi
if [[ -n "${RECEIPT_OUT}" ]]; then
  EXTRA_ARGS+=(--receipt-out "${RECEIPT_OUT}")
fi
if [[ "${MODE}" == "codegraph-improve" ]]; then
  EXTRA_ARGS+=(--require-mcp)
fi

node --experimental-strip-types "${ROOT_DIR}/src/cf-agents-maintainer.ts" "${EXTRA_ARGS[@]}"
