#!/usr/bin/env bash
# One-command release build for Rex Pocket:
#   scripts/build-apk.sh
# Installs/validates the pinned toolchain, creates the personal signing key on
# first use, assembles the release APK with web/ bundled, verifies its
# signature and writes dist/rex-pocket.apk plus dist/rex-pocket.apk.sha256.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=android-env.sh
source "$here/android-env.sh"

"$here/bootstrap-toolchain.sh"

cd "$REX_POCKET_ROOT"
for asset in index.html main.js socket.js rex-client.js terminal-engine.js style.css vendor/ghostty-vt.wasm; do
  if [[ ! -s "web/$asset" ]]; then
    echo "error: required APK asset web/$asset is missing or empty" >&2
    exit 1
  fi
done
avail=$(df -Pk "$REX_POCKET_ROOT" | awk 'NR == 2 { print int($4 / 1048576) }')
if (( avail < 2 )); then
  echo "error: $REX_POCKET_ROOT has ${avail} GiB free; the build needs 2 GiB" >&2
  exit 1
fi

# The release key must stay the same for every build, or Android refuses to
# install updates over an existing Rex Pocket. It lives outside the repo.
keystore="$REX_POCKET_SIGNING_DIR/rex-pocket-release.p12"
password_file="$REX_POCKET_SIGNING_DIR/keystore-password"
if [[ ! -f "$keystore" || ! -f "$password_file" ]]; then
  if [[ -e "$keystore" || -e "$password_file" ]]; then
    echo "error: incomplete signing material in $REX_POCKET_SIGNING_DIR; refusing to replace it" >&2
    exit 1
  fi
  (
    umask 077
    mkdir -p "$REX_POCKET_SIGNING_DIR"
    head -c 32 /dev/urandom | base64 -w0 | tr -d '/+=' >"$password_file"
    "$JAVA_HOME/bin/keytool" -genkeypair -noprompt \
      -storetype PKCS12 -keystore "$keystore" \
      -storepass:file "$password_file" -keypass:file "$password_file" \
      -alias rex-pocket -keyalg RSA -keysize 3072 -validity 10950 \
      -dname "CN=Rex Pocket personal release"
  )
  echo "Created personal signing key: $keystore (back it up; updates need the same key)"
fi
export REX_POCKET_KEYSTORE="$keystore"
export REX_POCKET_KEYSTORE_PASSWORD_FILE="$password_file"

./gradlew --no-daemon --console=plain :app:assembleRelease

mkdir -p dist
install -m 0644 app/build/outputs/apk/release/app-release.apk dist/rex-pocket.apk
"$ANDROID_HOME/build-tools/$REX_BUILD_TOOLS_VERSION/apksigner" verify --verbose --print-certs dist/rex-pocket.apk \
  | grep -E '^(Verified using|Signer #1 certificate (DN|SHA-256))'
(cd dist && sha256sum rex-pocket.apk >rex-pocket.apk.sha256)
echo "APK: $REX_POCKET_ROOT/dist/rex-pocket.apk"
cat dist/rex-pocket.apk.sha256
