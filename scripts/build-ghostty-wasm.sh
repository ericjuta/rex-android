#!/usr/bin/env bash
# Rebuild web/vendor/ghostty-vt.wasm: the official libghostty-vt WebAssembly
# module that web/terminal-engine.js uses to decode Rex terminal snapshots and
# emulate the live terminal stream.
#
# GHOSTTY_COMMIT must match the Ghostty commit pinned by the go-libghostty
# version linked into the Rex server (`go version -m /usr/bin/rex`, then the
# GIT_TAG in that go-libghostty module's CMakeLists.txt). Rex sends snapshots in
# Ghostty's snapshot format, which has no cross-version compatibility guarantee.
#
# Usage: scripts/build-ghostty-wasm.sh [--check]
#   --check  rebuild into the cache and compare with the vendored file only.
set -euo pipefail

GHOSTTY_COMMIT=f54340ad77814fe319d136e5e915d6a48de8dd23
ZIG_VERSION=0.17.0
ZIG_SHA256=1cbe9df9f27e6b78d14ccbca43b6703a404ef79ef1c463de901d7f088d4e2026
WASM_SHA256=ba981ddba9858c6baa780bfc64df1705a675b788b9a6c1389497ac90a8f2061e

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cache="${REX_ANDROID_WASM_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/rex-android-ghostty}"
out="$root/web/vendor/ghostty-vt.wasm"
check=false
[[ "${1:-}" == "--check" ]] && check=true

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) zig_host=x86_64-linux ;;
  *) echo "unsupported build host $(uname -s)-$(uname -m); add its Zig tarball and sha256" >&2; exit 1 ;;
esac

mkdir -p "$cache"
zig_dir="$cache/zig-$zig_host-$ZIG_VERSION"
if [[ ! -x "$zig_dir/zig" ]]; then
  tarball="$cache/zig-$zig_host-$ZIG_VERSION.tar.xz"
  curl -fsSLo "$tarball" "https://ziglang.org/download/$ZIG_VERSION/zig-$zig_host-$ZIG_VERSION.tar.xz"
  echo "$ZIG_SHA256  $tarball" | sha256sum -c -
  tar -xJf "$tarball" -C "$cache"
  rm "$tarball"
fi

src="$cache/ghostty-$GHOSTTY_COMMIT"
if [[ ! -d "$src/.git" ]]; then
  rm -rf "$src"
  git init -q "$src"
  git -C "$src" remote add origin https://github.com/ghostty-org/ghostty.git
  git -C "$src" fetch -q --depth 1 origin "$GHOSTTY_COMMIT"
  git -C "$src" checkout -q --detach FETCH_HEAD
fi
test "$(git -C "$src" rev-parse HEAD)" = "$GHOSTTY_COMMIT"

(
  cd "$src"
  ZIG_GLOBAL_CACHE_DIR="$cache/zig-global-cache" "$zig_dir/zig" build \
    -Demit-lib-vt -Dtarget=wasm32-freestanding -Doptimize=ReleaseSmall
)
built="$src/zig-out/bin/ghostty-vt.wasm"
actual="$(sha256sum "$built" | cut -d' ' -f1)"
if [[ "$actual" != "$WASM_SHA256" ]]; then
  echo "built wasm sha256 $actual differs from pinned $WASM_SHA256" >&2
  exit 1
fi

if $check; then
  cmp "$built" "$out"
  echo "web/vendor/ghostty-vt.wasm matches Ghostty $GHOSTTY_COMMIT (sha256 $actual)"
else
  install -D -m 0644 "$built" "$out"
  echo "wrote $out (sha256 $actual); update web/vendor/ghostty-vt.LICENSE.txt if the pin changed"
fi
