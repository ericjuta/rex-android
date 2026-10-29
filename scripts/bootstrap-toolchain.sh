#!/usr/bin/env bash
# Installs the pinned Rex Pocket build toolchain outside the repository:
# Temurin JDK, Android command-line tools, the SDK platform and build tools.
# Idempotent: anything already installed is kept. Gradle itself is fetched by
# ./gradlew and verified against distributionSha256Sum.
set -euo pipefail

# shellcheck source=android-env.sh
source "$(dirname "${BASH_SOURCE[0]}")/android-env.sh"

require_free_gib() {
  local dir=$1 need=$2 avail
  avail=$(df -Pk "$dir" | awk 'NR == 2 { print int($4 / 1048576) }')
  if (( avail < need )); then
    echo "error: $dir has ${avail} GiB free; Rex Pocket's toolchain needs ${need} GiB" >&2
    exit 1
  fi
}

# fetch URL DEST SHA256 [SHA1]: download over HTTPS and verify before use.
fetch() {
  local url=$1 dest=$2 sha256=$3 sha1=${4:-}
  if [[ ! -f "$dest" ]]; then
    curl -fL --retry 3 --proto '=https' --tlsv1.2 -o "$dest.part" "$url"
    mv "$dest.part" "$dest"
  fi
  if ! echo "$sha256  $dest" | sha256sum -c --quiet -; then
    rm -f "$dest"
    echo "error: SHA-256 mismatch for $url" >&2
    exit 1
  fi
  if [[ -n "$sha1" ]] && ! echo "$sha1  $dest" | sha1sum -c --quiet -; then
    rm -f "$dest"
    echo "error: SHA-1 mismatch for $url" >&2
    exit 1
  fi
}

mkdir -p "$REX_POCKET_TOOLCHAIN_DIR"
require_free_gib "$REX_POCKET_TOOLCHAIN_DIR" 6
downloads="$REX_POCKET_TOOLCHAIN_DIR/downloads"
mkdir -p "$downloads"

if [[ ! -x "$JAVA_HOME/bin/java" ]]; then
  archive="$downloads/$(basename "${REX_JDK_URL//%2B/+}")"
  fetch "$REX_JDK_URL" "$archive" "$REX_JDK_SHA256"
  staging=$(mktemp -d "$REX_POCKET_TOOLCHAIN_DIR/.jdk.XXXXXX")
  tar -xzf "$archive" -C "$staging" --strip-components=1
  mv "$staging" "$JAVA_HOME"
fi
# Temurin's release file: SEMANTIC_VERSION="21.0.13+9", IMPLEMENTOR="Eclipse Adoptium".
if ! grep -qx "SEMANTIC_VERSION=\"$REX_JDK_VERSION\"" "$JAVA_HOME/release" ||
   ! grep -qx 'IMPLEMENTOR="Eclipse Adoptium"' "$JAVA_HOME/release"; then
  echo "error: $JAVA_HOME is not Temurin $REX_JDK_VERSION; move it aside and rerun" >&2
  exit 1
fi

sdkmanager_bin="$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager"
if [[ ! -x "$sdkmanager_bin" ]]; then
  archive="$downloads/$(basename "$REX_CMDLINE_TOOLS_URL")"
  fetch "$REX_CMDLINE_TOOLS_URL" "$archive" "$REX_CMDLINE_TOOLS_SHA256" "$REX_CMDLINE_TOOLS_SHA1"
  mkdir -p "$ANDROID_HOME/cmdline-tools"
  staging=$(mktemp -d "$ANDROID_HOME/cmdline-tools/.staging.XXXXXX")
  unzip -q "$archive" -d "$staging"
  mv "$staging/cmdline-tools" "$ANDROID_HOME/cmdline-tools/latest"
  rmdir "$staging"
fi

if [[ ! -f "$ANDROID_HOME/licenses/android-sdk-license" ]]; then
  { yes || true; } | "$sdkmanager_bin" --sdk_root="$ANDROID_HOME" --licenses >/dev/null
fi

platform_dir="$ANDROID_HOME/platforms/${REX_SDK_PLATFORM#platforms;}"
if [[ ! -f "$platform_dir/android.jar" || ! -x "$ANDROID_HOME/build-tools/$REX_BUILD_TOOLS_VERSION/apksigner" ]]; then
  "$sdkmanager_bin" --sdk_root="$ANDROID_HOME" --install "$REX_SDK_PLATFORM" "build-tools;$REX_BUILD_TOOLS_VERSION"
fi

if ! echo "$REX_GRADLE_WRAPPER_SHA256  $REX_POCKET_ROOT/gradle/wrapper/gradle-wrapper.jar" | sha256sum -c --quiet -; then
  echo "error: gradle/wrapper/gradle-wrapper.jar does not match the pinned Gradle 8.14.3 wrapper" >&2
  exit 1
fi

echo "Toolchain ready: JAVA_HOME=$JAVA_HOME ANDROID_HOME=$ANDROID_HOME GRADLE_USER_HOME=$GRADLE_USER_HOME"
