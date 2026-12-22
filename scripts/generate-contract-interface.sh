#!/usr/bin/env bash
#
# generate-contract-interface.sh
#
# Generates a machine-readable contract interface artifact (the Soroban contract
# spec / ABI JSON) for the payment_router contract crates and writes it to
# docs/contract-interface.json.
#
# Usage:
#   scripts/generate-contract-interface.sh            # (re)generate the artifact
#   scripts/generate-contract-interface.sh --check    # verify committed artifact is current
#
# Options:
#   --check     Do not modify the working tree. Build the contract spec and
#               compare it against the committed docs/contract-interface.json.
#               Exits non-zero if the artifact is missing or out of date.
#   -h, --help  Show this help text.
#
# Artifact format
# ---------------
# The artifact is the JSON contract spec embedded in the compiled contract WASM,
# as extracted by the Stellar CLI (`stellar contract spec`). It is a single JSON
# document describing the contract's exported functions, their argument and
# return types, error enums, and custom types. It is intended to be consumed by
# clients, SDK generators, and integration tests.
#
# Versioning
# ----------
# The artifact is versioned alongside the source. Any change to the contract's
# public interface (exported functions, argument/return types, error codes, or
# custom types) changes the generated JSON and MUST be committed together with
# the corresponding contract change. The `--check` mode is intended to run in CI
# to guarantee the committed artifact never drifts from the contract source.
#
# Compatibility and rollout
# -------------------------
# - The artifact is a derived, read-only description of the contract interface;
#   it is not a source of truth. The contract source remains authoritative.
# - Consumers should treat additive changes (new functions, new optional
#   arguments, new error variants) as backward compatible and removals or type
#   changes as breaking.
# - When a breaking interface change is introduced, update the artifact in the
#   same change set and note the compatibility impact in the change description
#   so downstream clients can plan their rollout.
# - Existing deployed contract state is unaffected: this script only reads the
#   compiled WASM and never submits transactions or mutates on-chain state.
#
# Requirements:
#   - Rust toolchain with the wasm32-unknown-unknown target
#   - Stellar CLI (`stellar`) available on PATH
#
# Environment overrides:
#   CONTRACT_PACKAGE   Cargo package name to build (default: payment_router)
#   CONTRACT_WASM      Path to the built WASM file (default: derived from target dir)
#   ARTIFACT_PATH      Output artifact path (default: docs/contract-interface.json)
#   CARGO_TARGET_DIR   Cargo target directory (default: target)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

CONTRACT_PACKAGE="${CONTRACT_PACKAGE:-payment_router}"
ARTIFACT_PATH="${ARTIFACT_PATH:-${REPO_ROOT}/docs/contract-interface.json}"
CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-${REPO_ROOT}/target}"

CHECK_MODE=0

usage() {
  sed -n '2,60p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --check)
      CHECK_MODE=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "error: unknown argument: $1" >&2
      echo "run with --help for usage" >&2
      exit 2
      ;;
  esac
done

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "error: required command '$1' not found on PATH" >&2
    exit 1
  fi
}

require_cmd cargo
require_cmd stellar

# Build the contract WASM. This mirrors the build step used by
# scripts/generate-bindings.sh so both scripts consume the same artifact.
echo "==> Building ${CONTRACT_PACKAGE} (wasm32-unknown-unknown, release)"
(
  cd "${REPO_ROOT}"
  CARGO_TARGET_DIR="${CARGO_TARGET_DIR}" \
    cargo build --release --target wasm32-unknown-unknown -p "${CONTRACT_PACKAGE}"
)

# Resolve the built WASM path. Prefer an explicit override, otherwise locate the
# package's release WASM output.
if [[ -n "${CONTRACT_WASM:-}" ]]; then
  WASM_PATH="${CONTRACT_WASM}"
else
  WASM_DIR="${CARGO_TARGET_DIR}/wasm32-unknown-unknown/release"
  # Cargo names the output after the crate; normalize '-' to '_'.
  CRATE_NAME="${CONTRACT_PACKAGE//-/_}"
  WASM_PATH="${WASM_DIR}/${CRATE_NAME}.wasm"
fi

if [[ ! -f "${WASM_PATH}" ]]; then
  echo "error: built WASM not found at ${WASM_PATH}" >&2
  echo "hint: set CONTRACT_WASM to the correct path or check CONTRACT_PACKAGE" >&2
  exit 1
fi

echo "==> Extracting contract spec from ${WASM_PATH}"

TMP_ARTIFACT="$(mktemp)"
trap 'rm -f "${TMP_ARTIFACT}"' EXIT

# Extract the embedded contract spec as JSON. The Stellar CLI emits the spec
# document to stdout; write it to a temp file first so a failed extraction
# never clobbers the committed artifact.
if ! stellar contract spec --wasm "${WASM_PATH}" > "${TMP_ARTIFACT}"; then
  echo "error: failed to extract contract spec from ${WASM_PATH}" >&2
  exit 1
fi

if [[ ! -s "${TMP_ARTIFACT}" ]]; then
  echo "error: extracted contract spec is empty" >&2
  exit 1
fi

# Validate that the output is well-formed JSON when a JSON tool is available.
if command -v python3 >/dev/null 2>&1; then
  if ! python3 -c 'import json,sys; json.load(open(sys.argv[1]))' "${TMP_ARTIFACT}" 2>/dev/null; then
    echo "error: extracted contract spec is not valid JSON" >&2
    exit 1
  fi
fi

# Normalize with a trailing newline for stable diffs.
if [[ -n "$(tail -c 1 "${TMP_ARTIFACT}")" ]]; then
  printf '\n' >> "${TMP_ARTIFACT}"
fi

if [[ "${CHECK_MODE}" -eq 1 ]]; then
  if [[ ! -f "${ARTIFACT_PATH}" ]]; then
    echo "error: committed artifact not found at ${ARTIFACT_PATH}" >&2
    echo "hint: run scripts/generate-contract-interface.sh and commit the result" >&2
    exit 1
  fi

  if ! diff -u "${ARTIFACT_PATH}" "${TMP_ARTIFACT}"; then
    echo "error: ${ARTIFACT_PATH} is out of date" >&2
    echo "hint: run scripts/generate-contract-interface.sh and commit the result" >&2
    exit 1
  fi

  echo "==> Contract interface artifact is up to date"
  exit 0
fi

mkdir -p "$(dirname "${ARTIFACT_PATH}")"
cp "${TMP_ARTIFACT}" "${ARTIFACT_PATH}"
echo "==> Wrote contract interface artifact to ${ARTIFACT_PATH}"
</｜｜DSML｜｜ parameter>
</｜｜DSML｜｜ invoke>
</｜｜DSML｜｜ calls>