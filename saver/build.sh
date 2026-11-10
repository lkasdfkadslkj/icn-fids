#!/bin/sh
# 화면보호기 번들(saver/build/FIDS.saver)을 만든다. Xcode 없이 Command Line Tools만 있으면 된다.
set -eu
cd "$(dirname "$0")"

out=build/FIDS.saver
rm -rf "$out"
mkdir -p "$out/Contents/MacOS"
cp Info.plist "$out/Contents/Info.plist"
# 띄울 주소. 지정하지 않으면 Info.plist에 적힌 운영 주소를 쓴다.
# 가상 데이터로 볼 때: FIDS_SAVER_URL='http://127.0.0.1:4183/?t=ALL&d=ALL' saver/build.sh
if [ -n "${FIDS_SAVER_URL:-}" ]; then
  plutil -replace FIDSBoardURL -string "$FIDS_SAVER_URL" "$out/Contents/Info.plist"
fi

swiftc -O -parse-as-library -module-name FIDSSaver \
  -target "$(uname -m)-apple-macos14.0" \
  -emit-library -Xlinker -bundle \
  -framework ScreenSaver -framework WebKit \
  -o "$out/Contents/MacOS/FIDS" FIDSSaverView.swift

# 내 컴퓨터에서 만든 번들이라 임시 서명으로 충분하다. 다른 사람에게 주려면 개발자 서명과 공증이 필요하다.
codesign --force --sign - "$out"
echo "$PWD/$out"
