#!/bin/sh
# Runs the policy tests in the Cerbos image the stack pins, with the policies
# mounted where the stack mounts them: the defaults at /policies/default, a
# deployment's own at /policies/deployment. First the defaults alone
# (tests/), then each example deployment in layering_tests/ on top of them.
set -eu

image=ghcr.io/cerbos/cerbos:0.58.0@sha256:ef8fcc8b7a1b67fab17023113947b8f549a6225abca6cd693725242ad09322b4
access=$(cd "$(dirname "$0")" && pwd)

compile() {
  docker run --rm --network none \
    --volume "$access/policies:/policies/default:ro" "$@" \
    "$image" compile --tests=/tests /policies
}

compile --volume "$access/tests:/tests:ro"
for example in "$access"/layering_tests/*/; do
  compile --volume "${example}policies:/policies/deployment:ro" \
    --volume "${example}tests:/tests:ro"
done
