#!/usr/bin/env bash
# Builds the Windows app on Linux (the build VPS) or macOS. Output: windows/dist/Xtivio-win-x64.zip
# Needs the .NET SDK (10.x): https://dot.net  (or: apt/dnf install dotnet-sdk-10.0). Nothing else.
#   bash windows/build-win.sh            self-contained, no .NET needed on the PC (bigger)
#   FDD=1 bash windows/build-win.sh      framework-dependent, small, needs the .NET 10 Desktop Runtime on the PC
set -euo pipefail
cd "$(dirname "$0")"
# The version (n.n.n). XTIVIO_VER wins (xtivio-final-all.sh passes it). Otherwise it is read from config.js, which after the
# release minify step reads APP_VERSION:"1.0.15" (double quotes, no space), so both spellings are accepted.
ver="${XTIVIO_VER:-}"
if [ -z "$ver" ]; then
  ver=$(grep -oE "APP_VERSION['\"]?: *['\"][0-9.]+['\"]" ../web/assets/js/config.js | grep -oE "[0-9]+(\.[0-9]+)+" | head -1 || true)
fi
[ -n "$ver" ] || { echo "cannot read APP_VERSION from config.js (set XTIVIO_VER=n.n.n)"; exit 1; }
sc=true; [ "${FDD:-0}" = 1 ] && sc=false
rm -rf dist obj bin
dotnet publish Xtivio.Windows.csproj -c Release -r win-x64 --self-contained $sc \
  -p:Version="$ver.0" -p:PublishSingleFile=true -p:IncludeNativeLibrariesForSelfExtract=true \
  -p:DebugType=none -p:EnableCompressionInSingleFile=$sc -o dist/Xtivio
[ -f dist/Xtivio/Xtivio.exe ] && [ -f dist/Xtivio/web/index.html ] || { echo "publish output incomplete"; exit 1; }
(cd dist && rm -f Xtivio-win-x64.zip && python3 -c "
import zipfile,os
z=zipfile.ZipFile('Xtivio-win-x64.zip','w',zipfile.ZIP_DEFLATED)
for r,_,fs in os.walk('Xtivio'):
    for f in fs: p=os.path.join(r,f); z.write(p,p)
z.close()")
ls -lh dist/Xtivio-win-x64.zip
echo "Copy Xtivio-win-x64.zip to the Windows PC, unzip, run Xtivio\\Xtivio.exe (needs Edge WebView2 Runtime, present on Windows 11 and most Windows 10)."
