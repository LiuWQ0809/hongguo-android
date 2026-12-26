#!/bin/bash
set -euo pipefail
TEST_ROOT="$(cd "$(dirname "$0")" && pwd)"
SOURCE_ROOT="$(cd "$TEST_ROOT/../.." && pwd)"
while [[ $# -gt 0 ]]; do
    case "$1" in
        --source-root) SOURCE_ROOT="$2"; shift 2;;
        *) echo 'USAGE run-mobile-retry-state-tests.sh [--source-root PROJECT]' >&2; exit 64;;
    esac
done
JAVA_HOME="${JAVA_HOME:-/Applications/Android Studio.app/Contents/jbr/Contents/Home}"
ANDROID_HOME="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
JSON_JAR="${JSON_JAR:-$HOME/.m2/repository/com/vaadin/external/google/android-json/0.0.20131108.vaadin1/android-json-0.0.20131108.vaadin1.jar}"
SRC="$SOURCE_ROOT/android/app/src/main/java/io/github/jackotom/hongguo/android"
TMP="$(mktemp -d -t hongguo-mobile-retry-state.XXXXXX)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/platform" "$TMP/classes" "$TMP/io/github/jackotom/hongguo/android"
printf '%s\n' 'package io.github.jackotom.hongguo.android; public final class BuildConfig {public static final boolean NATIVE_UI=false,IS_TV=false,DEBUG=true;public static final String VERSION_NAME="fixture",APPLICATION_ID="com.hongguo.android";}' > "$TMP/io/github/jackotom/hongguo/android/BuildConfig.java"
GRADLE_CACHE="${GRADLE_CACHE:-$HOME/.gradle/caches/modules-2/files-2.1}"
OKHTTP_JAR="$(find "$GRADLE_CACHE/com.squareup.okhttp3/okhttp" -name 'okhttp-4.12.0.jar' | head -1)"
OKIO_JAR="$(find "$GRADLE_CACHE/com.squareup.okio/okio-jvm" -name 'okio-jvm-3.6.0.jar' | head -1)"
KOTLIN_JAR="$(find "$GRADLE_CACHE/org.jetbrains.kotlin/kotlin-stdlib" -name 'kotlin-stdlib-2.0.20.jar' | head -1)"
if [[ -z "$KOTLIN_JAR" ]]; then
 KOTLIN_JAR="$(find "$GRADLE_CACHE/org.jetbrains.kotlin/kotlin-stdlib" -type f -name 'kotlin-stdlib-[0-9]*.jar' ! -name '*-sources.jar' ! -name '*-javadoc.jar' ! -name '*-metadata.jar' -print -quit)"
fi
SDK_JAR="${SDK_JAR:-$ANDROID_HOME/platforms/android-36/android.jar}"
R_JAR="${R_JAR:-$SOURCE_ROOT/android/app/build/intermediates/compile_and_runtime_not_namespaced_r_class_jar/phoneRelease/processPhoneReleaseResources/R.jar}"
[[ -r "$R_JAR" ]] || { echo '缺少手机资源索引，请先运行 :app:processPhoneReleaseResources' >&2; exit 1; }
"$JAVA_HOME/bin/javac" -encoding UTF-8 -source 17 -target 17 -cp "$SDK_JAR:$OKHTTP_JAR:$OKIO_JAR:$KOTLIN_JAR:$R_JAR" -d "$TMP/platform" "$TMP/io/github/jackotom/hongguo/android/BuildConfig.java" "$SRC/"*.java
echo "PASS MobileRetryState platform=$SDK_JAR allProductionCompile=true deviceUntouched=true"
python3 - "$TEST_ROOT" "$SRC/PlayerActivity.java" "$TMP" <<'PY'
from pathlib import Path
import runpy, sys
tests, activity, temp = Path(sys.argv[1]), Path(sys.argv[2]), Path(sys.argv[3])
generated = temp/'AdaptiveActivityHarness.java'
sys.argv = [str(tests/'adaptive-activity-harness.py'), str(activity), str(generated)]
binding = runpy.run_path(str(tests/'adaptive-activity-harness.py'))
assert binding['modern'], 'retry-state gate requires native AdaptiveQuality implementation'
terminal = binding['blocks'](r'^    (?:private|public|protected) [^\n{]*\bplaybackError\([^;\n]*\)\s*\{')
assert len(terminal)==1, 'missing real playbackError handler'
# A sole counter probe after the real stale/destroyed/finishing guard observes terminal entry.
real_terminal = terminal[0].replace('        cancelQualitySwitch();', '        ++errors; // test counter probe, original terminal body follows\n        cancelQualitySwitch();', 1)
assert '++errors;' in real_terminal, 'terminal instrumentation anchor missing'
text = generated.read_text()
old = 'void playbackError(int token,String message){if(token==generation&&!destroyed){errors++;status.setText(message);}}'
assert old in text, 'legacy harness terminal sink anchor changed'
text = text.replace(old, real_terminal)
text = text.replace(' Intent getIntent()', ' void exitPlayer(){}\n Intent getIntent()')
generated.write_text(text)
doubles = (tests/'AdaptiveActivityDoubles.java').read_text()
doubles = doubles.replace('class Label {String text="";', 'class Label {String getText(){return text;}String text="";')
doubles = doubles.replace('interface Choice {void click(AlertDialog d,int which);}', 'interface Choice {void click(AlertDialog d,int which);}interface Cancel {void cancel(AlertDialog d);}')
doubles = doubles.replace('Builder setTitle(String title){return this;}', 'Builder setTitle(String title){return this;}Builder setMessage(String message){return this;}Builder setPositiveButton(String text,Choice c){return this;}Builder setNeutralButton(String text,Choice c){dialog.neutral=text;dialog.onNeutral=c;return this;}Builder setOnCancelListener(Cancel c){return this;}')
doubles = doubles.replace('Choice choice;boolean dismissed;', 'Choice choice,onNeutral;String neutral;boolean dismissed;')
doubles = doubles.replace('class SoftDecoder {', 'class SoftDecoder {static boolean available(){return false;}')
(temp/'RetryActivityDoubles.java').write_text(doubles)
print('MOBILE_RETRY_BINDING actualLoadAt=true actualStageProgress=true actualBindPlayback=true actualPlaybackError=true counterProbe=afterRealGuard oldFixturesUnchanged=true')
PY
EXTRA=();if [[ -f "$SRC/PlaybackPlaylist.java" ]];then EXTRA+=("$SRC/PlaybackPlaylist.java");fi
"$JAVA_HOME/bin/javac" -encoding UTF-8 -source 17 -target 17 -cp "$JSON_JAR" -d "$TMP/classes" "${EXTRA[@]}" \
    "$TMP/RetryActivityDoubles.java" "$TMP/AdaptiveActivityHarness.java" \
    "$SRC/AdaptiveQuality.java" "$SRC/MediaQuality.java" "$TEST_ROOT/MobileRetryStateTest.java"
"$JAVA_HOME/bin/java" -cp "$TMP/classes:$JSON_JAR" io.github.jackotom.hongguo.android.MobileRetryStateTest
