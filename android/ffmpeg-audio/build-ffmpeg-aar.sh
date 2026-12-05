#!/usr/bin/env bash
# Builds Xtivio's OPTIONAL FFmpeg audio module (LGPL) into one AAR, outside the app's own Gradle build.
#
# The two earlier attempts built the module inside the app's Gradle build (a vendored module, then a
# composite build) and failed on Gradle plugin conflicts. This script builds it where Media3 expects
# to be built (its own checkout, its own Gradle) and leaves you ONE file to copy into the app:
#
#     app/libs/media3-decoder-ffmpeg.aar
#
# With that file present, app/build.gradle links it. Without it the app builds exactly as before.
#
# Needs (Linux x86_64, e.g. the build VPS): git, JDK 17+, Android SDK (ANDROID_HOME) with CMake
# installed (sdkmanager "cmake;3.22.1"), and the Android NDK r26b (NDK_PATH).
#
# Usage:  NDK_PATH=/path/to/android-ndk-r26b ANDROID_HOME=/path/to/sdk bash build-ffmpeg-aar.sh
# Output: $OUT_DIR/media3-decoder-ffmpeg.aar and $OUT_DIR/FFMPEG-SOURCE.txt (the exact FFmpeg source and
#         configuration, which the LGPL asks us to make available alongside the app).
set -euo pipefail

MEDIA3_TAG="${MEDIA3_TAG:-1.11.0}"           # must equal media3_version in app/build.gradle
FFMPEG_BRANCH="${FFMPEG_BRANCH:-release/6.0}" # the Media3 README recommends 6.0
ANDROID_ABI="${ANDROID_ABI:-24}"             # minimum API level; must not exceed the app's minSdk (24)
HOST_PLATFORM="${HOST_PLATFORM:-linux-x86_64}"
WORK="${WORK:-$HOME/xtivio-ffmpeg-aar}"
OUT_DIR="${OUT_DIR:-$PWD}"
NDK_PATH="${NDK_PATH:-}"
# Audio only. aac is the one that plays HE-AAC with implicit SBR (the Onn-box case); ac3/eac3/dca/mlp/truehd
# are the surround formats most Android devices have no decoder for. No --enable-gpl, no --enable-nonfree.
ENABLED_DECODERS=(aac ac3 eac3 dca mlp truehd flac alac vorbis opus mp3 mp2)

die() { echo "ERROR: $*" >&2; exit 1; }
[ -n "$NDK_PATH" ] && [ -d "$NDK_PATH/toolchains/llvm/prebuilt/$HOST_PLATFORM" ] || die "set NDK_PATH to the Android NDK r26b folder"
[ -n "${ANDROID_HOME:-}" ] && [ -d "$ANDROID_HOME" ] || die "set ANDROID_HOME to the Android SDK folder"
command -v git >/dev/null || die "git is required"
command -v java >/dev/null || die "JDK 17+ is required"

mkdir -p "$WORK" "$OUT_DIR"
cd "$WORK"
if [ ! -d media3-checkout ]; then
  git clone --depth 1 --branch "$MEDIA3_TAG" https://github.com/androidx/media.git media3-checkout
fi
cd media3-checkout
MEDIA3_DIR="$(pwd)"
FFMPEG_MODULE_PATH="$MEDIA3_DIR/libraries/decoder_ffmpeg/src/main"

cd "$FFMPEG_MODULE_PATH/jni"
if [ ! -d ffmpeg ]; then
  git clone https://git.ffmpeg.org/ffmpeg.git --branch="$FFMPEG_BRANCH" --depth=1 ffmpeg
fi
FFMPEG_COMMIT="$(git -C ffmpeg rev-parse HEAD)"

echo "== Building FFmpeg ($FFMPEG_BRANCH $FFMPEG_COMMIT) for: ${ENABLED_DECODERS[*]}"
./build_ffmpeg.sh "$FFMPEG_MODULE_PATH" "$NDK_PATH" "$HOST_PLATFORM" "$ANDROID_ABI" "${ENABLED_DECODERS[@]}"

echo "== Building the Media3 module AAR"
cd "$MEDIA3_DIR"
printf 'sdk.dir=%s\n' "$ANDROID_HOME" > local.properties
export ANDROID_NDK_HOME="$NDK_PATH"
PROJ="$(./gradlew -q projects 2>/dev/null | grep -o -E ":[A-Za-z0-9_-]*ffmpeg[A-Za-z0-9_-]*" | head -1 || true)"
[ -n "$PROJ" ] || die "could not find the FFmpeg module in './gradlew projects' (run it by hand and look for 'ffmpeg')"
echo "   Gradle project: $PROJ"
./gradlew "$PROJ:assembleRelease"

AAR="$(find "$MEDIA3_DIR" -path '*decoder_ffmpeg*' -name '*.aar' -not -path '*/intermediates/*' | grep -i release | head -1 || true)"
[ -n "$AAR" ] || AAR="$(find "$MEDIA3_DIR" -path '*decoder_ffmpeg*' -name '*.aar' | head -1 || true)"
[ -n "$AAR" ] || die "no .aar produced; look under $MEDIA3_DIR/libraries/decoder_ffmpeg"
cp "$AAR" "$OUT_DIR/media3-decoder-ffmpeg.aar"

{
  echo "Xtivio FFmpeg audio module"
  echo "FFmpeg source: https://git.ffmpeg.org/ffmpeg.git branch $FFMPEG_BRANCH, commit $FFMPEG_COMMIT (unmodified)"
  echo "Media3 build files: https://github.com/androidx/media tag $MEDIA3_TAG (libraries/decoder_ffmpeg, build_ffmpeg.sh)"
  echo "Decoders enabled: ${ENABLED_DECODERS[*]}"
  echo "Built without --enable-gpl and without --enable-nonfree (LGPL v2.1 or later), as shared code in a JNI library."
  echo "Android API level $ANDROID_ABI, NDK $(basename "$NDK_PATH")"
} > "$OUT_DIR/FFMPEG-SOURCE.txt"

echo
ls -l "$OUT_DIR/media3-decoder-ffmpeg.aar"
unzip -l "$OUT_DIR/media3-decoder-ffmpeg.aar" | grep -E '\.so' || true
echo
echo "Next: copy media3-decoder-ffmpeg.aar to app/libs/ in the Xtivio project and build as usual."
