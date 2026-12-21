#!/bin/sh
# Check the model, the proofs and the scenarios; build the vault, the stand-in for Jupiter and the Day 0 spike;
# run the LiteSVM tests. Optional argument: random steps per seed (default 2000).
set -e
cd "$(dirname "$0")/.."
lake build
lake build Program Mock Spike
lake env lean scripts/CheckAxioms.lean
mkdir -p build
lake exe lean-svm build Program Program.entrypoint -o build/lumi.so
lake exe lean-svm build Mock Mock.entrypoint -o build/mock.so
lake exe lean-svm build Spike Spike.entrypoint -o build/spike.so
ls -l build/lumi.so
shasum -a 256 build/lumi.so
cd litesvm
cargo run --release --quiet --bin vault -- ../build/lumi.so ../build/mock.so "${1:-2000}"
cargo run --release --quiet --bin lumi-vault-tests -- ../build/spike.so
