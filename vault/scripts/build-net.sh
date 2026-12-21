#!/bin/sh
# Build the vault for a network other than mainnet's defaults:
#   scripts/build-net.sh <name> <exchange program id> <fee owner address>
# On devnet the exchange is the test stand-in (Mock.lean), since Jupiter doesn't run there.
# Writes ProgramNet.lean (generated, not committed) and build/lumi-<name>.so.
set -e
cd "$(dirname "$0")/.."
NAME="$1"; EXCHANGE="$2"; FEE="$3"
[ -n "$NAME" ] && [ -n "$EXCHANGE" ] && [ -n "$FEE" ] || { echo "usage: $0 <name> <exchange> <fee owner>"; exit 1; }
python3 -I scripts/net.py Program.lean ProgramNet.lean "$EXCHANGE" "$FEE"
lake build ProgramNet
mkdir -p build
lake exe lean-svm build ProgramNet ProgramNet.entrypoint -o "build/lumi-$NAME.so"
shasum -a 256 "build/lumi-$NAME.so"
