#!/usr/bin/env bash
# WASM artifact verification for CI (Linux).
# - Prints SHA-256, size, exports, toolchain, source commit, Cargo.lock digest.
# - Hard-fails if exported function NAMES differ from the accepted ABI.
# - Hash mismatch vs the accepted local baseline is reported as a warning
#   (provenance difference), never by overwriting the accepted digest and
#   never claimed as reproducibility unless hashes actually match.
set -euo pipefail

WASM="${1:-contract/target/wasm32-unknown-unknown/release/agentfence.wasm}"
EXPECTED_SHA256="BAC591F5F17CAF33625C36E4E8C22C9CC359E0C4936E8EA5D1D354859998B38F"
EXPECTED_SIZE="649382"
EXPECTED_EXPORTS="scripts/ci/expected-exports.txt"
OUT_DIR="wasm-artifact"
mkdir -p "$OUT_DIR"

SIZE=$(stat -c %s "$WASM")
SHA256=$(sha256sum "$WASM" | awk '{print toupper($1)}')
LOCK_SHA256=$(sha256sum contract/Cargo.lock | awk '{print toupper($1)}')
COMMIT=$(git rev-parse HEAD)
TOOLCHAIN=$(rustc --version 2>/dev/null || echo "rustc unavailable")

python3 - "$WASM" "$OUT_DIR/exports.txt" <<'PY'
import sys
data = open(sys.argv[1], 'rb').read()
i = 8
def rd():
    global i
    shift = 0; result = 0
    while True:
        b = data[i]; i += 1
        result |= (b & 127) << shift; shift += 7
        if b < 128: break
    return result
names = []
while i < len(data):
    sec = data[i]; i += 1
    length = rd(); end = i + length
    if sec == 7:
        n = rd()
        for _ in range(n):
            nl = rd()
            names.append(data[i:i+nl].decode('utf-8', 'replace')); i += nl
            i += 1  # kind
            rd()    # index LEB128
    i = end
funcs = sorted(x for x in names if x != 'memory')
open(sys.argv[2], 'w').write('\n'.join(funcs) + '\n')
PY

if ! diff -u "$EXPECTED_EXPORTS" "$OUT_DIR/exports.txt"; then
  echo "::error::Exported function names differ from accepted ABI ($EXPECTED_EXPORTS)"
  exit 1
fi

{
  echo "wasm_path=$WASM"
  echo "size_bytes=$SIZE"
  echo "sha256=$SHA256"
  echo "cargo_lock_sha256=$LOCK_SHA256"
  echo "source_commit=$COMMIT"
  echo "rustc=$TOOLCHAIN"
  echo "os=$(uname -s) $(uname -m)"
} | tee "$OUT_DIR/metadata.txt"

cp "$WASM" "$OUT_DIR/agentfence.wasm"
cp "$EXPECTED_EXPORTS" "$OUT_DIR/expected-exports.txt"

if [ "$SHA256" != "$EXPECTED_SHA256" ] || [ "$SIZE" != "$EXPECTED_SIZE" ]; then
  echo "::warning::WASM provenance difference: built sha256=$SHA256 size=$SIZE; accepted local baseline sha256=$EXPECTED_SHA256 size=$EXPECTED_SIZE. Not claimed reproducible; accepted digest is not overwritten."
else
  echo "WASM hash and size match accepted local baseline."
fi
