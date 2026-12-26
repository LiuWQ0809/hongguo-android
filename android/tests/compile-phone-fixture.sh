# 由手机端 Activity 测试加载，使用同一套 SDK、资源及依赖编译生产源码。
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
