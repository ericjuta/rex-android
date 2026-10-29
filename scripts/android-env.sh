# shellcheck shell=bash
# Shared, pinned Android toolchain settings for Rex Pocket. Source this file;
# it only sets variables and never downloads anything.
#
# Large toolchains, caches and the personal signing key stay outside the repo:
#   REX_POCKET_TOOLCHAIN_DIR  JDK, Android SDK, Gradle caches
#                             (default: $XDG_CACHE_HOME/rex-pocket, else ~/.cache/rex-pocket)
#   REX_POCKET_SIGNING_DIR    release keystore + password file
#                             (default: $XDG_CONFIG_HOME/rex-pocket/signing, else ~/.config/rex-pocket/signing)

REX_POCKET_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REX_POCKET_TOOLCHAIN_DIR="${REX_POCKET_TOOLCHAIN_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/rex-pocket}"
REX_POCKET_SIGNING_DIR="${REX_POCKET_SIGNING_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/rex-pocket/signing}"

# Eclipse Temurin JDK 21 LTS. SHA-256 published by the Adoptium API.
REX_JDK_VERSION="21.0.13+9"
REX_JDK_URL="https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.13%2B9/OpenJDK21U-jdk_x64_linux_hotspot_21.0.13_9.tar.gz"
REX_JDK_SHA256="d7f5d5cf865a2902b70ff549b97586a7d3f234e016f041ab447ea740c7d66d1c"

# Android SDK command-line tools 23.0 (build 16111833). Google's repository
# manifest (repository2-3.xml) publishes the SHA-1; the SHA-256 was recorded
# from that verified download.
REX_CMDLINE_TOOLS_URL="https://dl.google.com/android/repository/commandlinetools-linux-16111833_latest.zip"
REX_CMDLINE_TOOLS_SHA1="e025545c62a8e64c7559119566a569fb1dec5f60"
REX_CMDLINE_TOOLS_SHA256="0877a1d048fe4a24efe2eff536ca4223f7adeb58648bb81909d33c446918cfa8"

# SDK packages used by app/build.gradle (compileSdk 36, buildToolsVersion).
# sdkmanager verifies each package against Google's repository manifest.
REX_SDK_PLATFORM="platforms;android-36"
REX_BUILD_TOOLS_VERSION="36.0.0"

# Gradle 8.14.3 wrapper JAR SHA-256, published by services.gradle.org. The
# distribution itself is pinned by distributionSha256Sum in
# gradle/wrapper/gradle-wrapper.properties.
REX_GRADLE_WRAPPER_SHA256="7d3a4ac4de1c32b59bc6a4eb8ecb8e612ccd0cf1ae1e99f66902da64df296172"

export JAVA_HOME="$REX_POCKET_TOOLCHAIN_DIR/jdk"
export ANDROID_HOME="$REX_POCKET_TOOLCHAIN_DIR/android-sdk"
export ANDROID_USER_HOME="$REX_POCKET_TOOLCHAIN_DIR/android-user"
export GRADLE_USER_HOME="$REX_POCKET_TOOLCHAIN_DIR/gradle"
export REX_POCKET_SIGNING_DIR
export PATH="$JAVA_HOME/bin:$ANDROID_HOME/cmdline-tools/latest/bin:$ANDROID_HOME/platform-tools:$PATH"
