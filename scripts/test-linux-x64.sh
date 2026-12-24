#!/usr/bin/env bash
set -euo pipefail

usage='Usage: MALIGATOR_DRIVER_PACK=/path/to/pack.json scripts/test-linux-x64.sh tests/path.test.ts [-t NAME] [Vitest options]'
if [[ ${1:-} == --help || ${1:-} == -h ]]; then
  echo "$usage"
  exit 0
fi

cd "$(dirname "$0")/.."
checkout=$(pwd -P)
test_file=${1:-}
test_file=${test_file#./}
test_file=${test_file#"$checkout/"}
if [[ "$test_file" != *.test.ts || ! -f "$test_file" || "$test_file" == /* ]]; then
  echo "$usage" >&2
  exit 2
fi
shift

pack=${MALIGATOR_DRIVER_PACK:?Set MALIGATOR_DRIVER_PACK to a prepared x86_64-unknown-linux-gnu pack.json}
pack_dir=$(cd "$(dirname "$pack")" && pwd -P)
pack_name=$(basename "$pack")
if [[ ! -f "$pack_dir/$pack_name" ]] ||
  ! node -e 'const pack = require(process.argv[1]); process.exitCode = Number(pack.target !== "x86_64-unknown-linux-gnu")' "$pack_dir/$pack_name"; then
  echo "Expected an x86_64-unknown-linux-gnu pack manifest at $pack_dir/$pack_name" >&2
  exit 2
fi

if ! docker info --format '{{.ServerVersion}}' >/dev/null 2>&1 &&
  [[ $(uname -s) == Darwin ]] && command -v orbctl >/dev/null &&
  [[ $(orbctl status) == Stopped ]]; then
  orbctl start
fi

# Match the driver job's toolchain versions.
node_version=$(sed -n 's/^    default: \([0-9][0-9.]*\)$/\1/p' .github/actions/setup-linux/action.yml)
rust_version=$(sed -n 's/^channel = "\([^"]*\)"/\1/p' runtime/rust/rust-toolchain.toml)
llvm_version=$(sed -n 's/^    - name: Select LLVM \([0-9][0-9]*\)$/\1/p' .github/actions/setup-llvm/action.yml)
workspace_id=$(printf '%s' "$checkout" | shasum -a 256 | cut -c1-12)
prefix="maligator-x64-tests-$workspace_id"
recipe=$(cat <<'DOCKERFILE'
ARG NODE_IMAGE=node:bookworm-slim
FROM ${NODE_IMAGE} AS node
# Ubuntu 26.04 tar fails to extract archives under Rosetta.
FROM ubuntu:24.04
ARG RUST_VERSION
ARG LLVM_VERSION
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl g++ git make pkg-config xz-utils \
    && curl -fsSL --retry 3 https://apt.llvm.org/llvm-snapshot.gpg.key -o /usr/share/keyrings/apt.llvm.org.asc \
    && printf 'deb [signed-by=/usr/share/keyrings/apt.llvm.org.asc] https://apt.llvm.org/noble/ llvm-toolchain-noble-%s main\n' "$LLVM_VERSION" > /etc/apt/sources.list.d/llvm.list \
    && apt-get update && apt-get install -y --no-install-recommends \
      "clang-$LLVM_VERSION" "llvm-$LLVM_VERSION" "lld-$LLVM_VERSION" "libclang-rt-$LLVM_VERSION-dev" \
    && ln -s "/usr/bin/ld.lld-$LLVM_VERSION" /usr/local/bin/ld.lld \
    && ln -s "/usr/bin/llvm-objdump-$LLVM_VERSION" /usr/local/bin/llvm-objdump \
    && rm -rf /var/lib/apt/lists/*
COPY --from=node /usr/local/ /usr/local/
RUN curl -fsSL --retry 3 https://static.rust-lang.org/rustup/dist/x86_64-unknown-linux-gnu/rustup-init -o /tmp/rustup-init \
    && chmod +x /tmp/rustup-init \
    && /tmp/rustup-init -y --profile minimal --default-toolchain "$RUST_VERSION" --no-modify-path \
    && rm /tmp/rustup-init
ENV CC=clang-${LLVM_VERSION} CXX=clang++-${LLVM_VERSION}
ENV PATH=/root/.cargo/bin:$PATH
DOCKERFILE
)
image_id=$(printf '%s\n' "$node_version" "$rust_version" "$llvm_version" "$recipe" | shasum -a 256 | cut -c1-12)
image="$prefix:$image_id"
if ! docker image inspect "$image" >/dev/null 2>&1; then
  printf '%s\n' "$recipe" | docker build --platform linux/amd64 --tag "$image" \
    --build-arg "NODE_IMAGE=node:$node_version-bookworm-slim" --build-arg "RUST_VERSION=$rust_version" \
    --build-arg "LLVM_VERSION=$llvm_version" -
fi

vitest_arguments=(run --project unit)
if grep -Fxq "$test_file" tests/test-suite-unit-full-only.txt; then
  vitest_arguments+=(--maligator-unit-full-only --testTimeout=60000)
elif [[ "$test_file" == tests/native/* || "$test_file" == packages/*/tests/native/* ]]; then
  vitest_arguments=(run --project native)
fi
dependencies_id=$(
  shopt -s nullglob
  shasum -a 256 package.json package-lock.json patches/*.patch | shasum -a 256 | cut -c1-12
)

exec docker run --rm --init --platform linux/amd64 --cpus=4 --memory=5g \
  --name "$prefix-$$" --workdir /workspace \
  --mount "type=bind,source=$checkout,target=/workspace" \
  --mount "type=bind,source=$pack_dir,target=/runtime-pack,readonly" \
  --mount "type=volume,source=$prefix-node-$node_version-$dependencies_id,target=/workspace/node_modules,volume-nocopy" \
  --mount "type=volume,source=$prefix-cache,target=/workspace/.cache,volume-nocopy" \
  --env "MALIGATOR_DRIVER_PACK=/runtime-pack/$pack_name" \
  --env MALIGATOR_CACHE_DIR=/workspace/.cache/linux-x64 \
  --env MALIGATOR_WORKERS=4 \
  "$image" nice -n 15 bash -euc '
    (
      flock 9
      if [[ ! -f node_modules/.linux-x64-installed ]]; then
        npm ci --no-audit --no-fund
        touch node_modules/.linux-x64-installed
      fi
    ) 9>.cache/linux-x64-npm.lock
    npm run env:check -- --json > .cache/linux-x64-env.json || {
      cat .cache/linux-x64-env.json >&2
      exit 1
    }
    ZIG=$(node --input-type=module <<JS
    import { maligatorCacheDirectory } from "./src/cache-root.ts";
    import { installPinnedDownload, pinnedZigDownload } from "./src/toolchain-fetch.ts";

    const cache = maligatorCacheDirectory();
    const zig = pinnedZigDownload(process.platform, process.arch, cache);
    if (!zig) throw new Error("No pinned Zig for this host");
    installPinnedDownload(zig, cache);
    console.log(zig.executable);
JS
    )
    export ZIG
    exec node scripts/vitest.ts "$@"
  ' bash "${vitest_arguments[@]}" "$test_file" "$@"
