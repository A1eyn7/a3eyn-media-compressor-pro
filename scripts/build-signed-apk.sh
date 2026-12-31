#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DIST_DIR="${ROOT_DIR}/dist"
mkdir -p "${DIST_DIR}"

# 1. Sync web assets, local FFmpeg WASM runtime, and @a3eyn launcher icons
node "${ROOT_DIR}/scripts/prepare-assets.js"
npx cap sync android
node "${ROOT_DIR}/scripts/generate-android-icons.js"

# 2. Compile Release APK via Gradle
chmod +x "${ROOT_DIR}/android/gradlew"
"${ROOT_DIR}/android/gradlew" -p "${ROOT_DIR}/android" assembleRelease --no-daemon

UNSIGNED_APK="${ROOT_DIR}/android/app/build/outputs/apk/release/app-release-unsigned.apk"
ALIGNED_APK="${DIST_DIR}/app-release-aligned.apk"
FINAL_APK="${DIST_DIR}/A3EYN-Media-Studio-v1.0.0.apk"

# 3. Locate Android SDK build-tools (zipalign & apksigner)
SDK_ROOT="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-/opt/android-sdk}}"
BUILD_TOOLS_DIR="$(ls -d "${SDK_ROOT}/build-tools/"* | sort -V | tail -n 1)"
ZIPALIGN="${BUILD_TOOLS_DIR}/zipalign"
APKSIGNER="${BUILD_TOOLS_DIR}/apksigner"

# 4. Sign with v1/v2/v3 APK signatures so Android devices install cleanly
KEYSTORE_PATH="${ANDROID_KEYSTORE_PATH:-/tmp/a3eyn-release.jks}"
KEY_ALIAS="${ANDROID_KEY_ALIAS:-a3eyn}"
KEY_PASS="${ANDROID_KEY_PASS:-a3eynStudio2026}"

if [ ! -f "${KEYSTORE_PATH}" ]; then
  keytool -genkeypair -noprompt \
    -keystore "${KEYSTORE_PATH}" \
    -alias "${KEY_ALIAS}" \
    -keyalg RSA \
    -keysize 2048 \
    -validity 10000 \
    -storepass "${KEY_PASS}" \
    -keypass "${KEY_PASS}" \
    -dname "CN=A3EYN Media Studio, OU=NEXUS, O=A3EYN, L=Baghdad, C=IQ"
fi

rm -f "${ALIGNED_APK}" "${FINAL_APK}"
"${ZIPALIGN}" -p 4 "${UNSIGNED_APK}" "${ALIGNED_APK}"
"${APKSIGNER}" sign \
  --ks "${KEYSTORE_PATH}" \
  --ks-key-alias "${KEY_ALIAS}" \
  --ks-pass "pass:${KEY_PASS}" \
  --key-pass "pass:${KEY_PASS}" \
  --out "${FINAL_APK}" \
  "${ALIGNED_APK}"

rm -f "${ALIGNED_APK}" "${FINAL_APK}.idsig"
"${APKSIGNER}" verify --verbose "${FINAL_APK}"
ls -lh "${FINAL_APK}"
