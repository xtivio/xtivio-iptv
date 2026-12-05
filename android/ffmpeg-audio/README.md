# Optional FFmpeg audio module

Xtivio's Android player (ExoPlayer / Media3) can decode more audio formats when an FFmpeg module is added:
HE-AAC with implicit SBR (the reason some TV boxes play no sound or refuse a stream that plays on a phone),
AC-3, E-AC-3, DTS, MLP/TrueHD, FLAC, ALAC, Vorbis, Opus, MP3 and MP2.

It is **optional**. Without `app/libs/media3-decoder-ffmpeg.aar` the app builds and runs exactly as before.

## Build it

On a Linux x86_64 machine with git, JDK 17+, the Android SDK (with CMake) and NDK r26b:

    NDK_PATH=/path/to/android-ndk-r26b ANDROID_HOME=/path/to/sdk bash build-ffmpeg-aar.sh

Copy the resulting `media3-decoder-ffmpeg.aar` to `app/libs/` and build the app as usual. Keep
`FFMPEG-SOURCE.txt` next to the release: it names the exact FFmpeg source and configuration.

`MEDIA3_TAG` in the script must equal `media3_version` in `app/build.gradle`.

## How the app uses it

* Normally the platform decoders are used and FFmpeg only picks up formats the device has no decoder for
  (extension renderer mode ON), so audio passthrough to a receiver is unchanged.
* If an audio decoder fails during playback, the player is rebuilt once with FFmpeg preferred
  and playback restarts (`ExoController.kt`). This stays on until the app is closed.

## Licence

FFmpeg is built **without** `--enable-gpl` and `--enable-nonfree`, so it is LGPL v2.1 or later, loaded as a
separate shared library. Do not use prebuilt packages that were built with GPL options. The FFmpeg source
used, unmodified, is named in `FFMPEG-SOURCE.txt`. See `../THIRD-PARTY-NOTICES.md`.
