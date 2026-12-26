#!/bin/bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SOURCE_ROOT="${HONGGUO_SOURCE_ROOT:-$ROOT}"
if [[ $# -gt 0 ]]; then
  [[ $# -eq 2 && "$1" = --source-root ]] || { echo 'usage: run-media-response-tests.sh [--source-root DIRECTORY]' >&2; exit 64; }
  SOURCE_ROOT="$2"
fi
JAVA_HOME="${JAVA_HOME:-/Applications/Android Studio.app/Contents/jbr/Contents/Home}"
TMP="$(mktemp -d -t hongguo-media-response.XXXXXX)"
trap 'rm -rf "$TMP"' EXIT
JSON_JAR="${JSON_JAR:-$HOME/.m2/repository/com/vaadin/external/google/android-json/0.0.20131108.vaadin1/android-json-0.0.20131108.vaadin1.jar}"
"$JAVA_HOME/bin/javac" -encoding UTF-8 -cp "$JSON_JAR" -d "$TMP" "$ROOT/android/tests/host-platform/android/os/Build.java" "$SOURCE_ROOT/android/app/src/main/java/io/github/jackotom/hongguo/android/NetworkGuard.java" "$ROOT/android/tests/MediaResponseTest.java"
"$JAVA_HOME/bin/java" -cp "$TMP:$JSON_JAR" io.github.jackotom.hongguo.android.MediaResponseTest
PLATFORM="${SDK_JAR:-${ANDROID_HOME:-$HOME/Library/Android/sdk}/platforms/android-36/android.jar}"
if [[ -f "$PLATFORM" ]]; then
    "$JAVA_HOME/bin/javac" --release 17 -cp "$TMP:$PLATFORM:$JSON_JAR" -d "$TMP" "$SOURCE_ROOT/android/app/src/main/java/io/github/jackotom/hongguo/android/OfflineRange.java" "$ROOT/android/tests/OfflineRangeResponseTest.java"
    "$JAVA_HOME/bin/java" -cp "$TMP:$PLATFORM:$JSON_JAR" io.github.jackotom.hongguo.android.OfflineRangeResponseTest
else echo "SKIP OfflineRangeResponseTest - 需要设置 SDK_JAR"; fi
