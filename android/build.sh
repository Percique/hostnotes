#!/bin/bash
# Builds and signs the Hostnotes Android APK without Gradle.
# Usage: ./build.sh [--debug]
# Optional env vars:
#   ANDROID_HOME / ANDROID_SDK_ROOT   Android SDK path (auto-detected if unset)
#   JAVA_HOME                         JDK 17+ path (uses PATH if unset)
#   SITE                              Optional URL to prefill the Connect screen
#   HOSTNOTES_KEYSTORE                Path to signing keystore
#   HOSTNOTES_KEYSTORE_PASSWORD       Password for HOSTNOTES_KEYSTORE
#   HOSTNOTES_KEY_ALIAS               Optional key alias (auto-detected if unset)
set -euo pipefail
cd "$(dirname "$0")"

die() { echo "Error: $*" >&2; exit 1; }

DBG=
NAME=hostnotes
case "${1:-}" in
  "") ;;
  --debug) DBG=--debug-mode; NAME=hostnotes-debug ;;
  *) die "Unknown option: $1 (usage: ./build.sh [--debug])" ;;
esac

# ---- Locate JDK (javac + keytool)
if [ -n "${JAVA_HOME:-}" ] && [ -x "$JAVA_HOME/bin/javac" ]; then
  PATH="$JAVA_HOME/bin:$PATH"
elif ! command -v javac >/dev/null 2>&1; then
  for cand in \
    /opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home \
    /usr/local/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home \
    /opt/homebrew/opt/openjdk/libexec/openjdk.jdk/Contents/Home; do
    if [ -x "$cand/bin/javac" ]; then
      export JAVA_HOME="$cand"
      PATH="$JAVA_HOME/bin:$PATH"
      break
    fi
  done
fi
command -v javac >/dev/null 2>&1 || die "javac not found. Install JDK 17+ and set JAVA_HOME or PATH."
command -v keytool >/dev/null 2>&1 || die "keytool not found. Install JDK 17+ and set JAVA_HOME or PATH."
command -v zip >/dev/null 2>&1 || die "zip not found. Please install the 'zip' command."

# ---- Locate Android SDK (build-tools + platforms/android-35)
SDK=
for cand in \
  "${ANDROID_HOME:-}" \
  "${ANDROID_SDK_ROOT:-}" \
  /opt/homebrew/share/android-commandlinetools \
  "$HOME/Library/Android/sdk" \
  "$HOME/Android/Sdk" \
  /usr/lib/android-sdk; do
  if [ -n "$cand" ] && [ -d "$cand/build-tools" ] && [ -d "$cand/platforms" ]; then
    SDK="$cand"
    break
  fi
done
[ -n "$SDK" ] || die "Android SDK not found. Set ANDROID_HOME to an SDK containing build-tools and platforms/android-35."

BT=
for d in "$SDK"/build-tools/35.* "$SDK"/build-tools/*; do
  if [ -x "$d/aapt2" ] && [ -x "$d/d8" ] && [ -x "$d/zipalign" ] && [ -x "$d/apksigner" ]; then
    BT="$d"
  fi
done
[ -n "$BT" ] || die "Android build-tools (aapt2, d8, zipalign, apksigner) not found under $SDK/build-tools."

AJ="$SDK/platforms/android-35/android.jar"
[ -f "$AJ" ] || die "Android 35 platform not found at $AJ. Install 'platforms;android-35'."

# ---- Compile resources, Java sources, and DEX
rm -rf out/gen out/cls out/dex out/cfg out/u.apk out/a.apk out/res.zip out/cfg.zip
mkdir -p out/gen out/cls out/dex out/cfg/values

PREFILL_XML=$(printf '%s' "${SITE:-}" | sed 's/&/\&amp;/g; s/</\&lt;/g; s/>/\&gt;/g')
printf '<resources><string name="prefill_site" translatable="false">%s</string></resources>\n' "$PREFILL_XML" > out/cfg/values/prefill.xml

"$BT/aapt2" compile --dir res -o out/res.zip
"$BT/aapt2" compile --dir out/cfg -o out/cfg.zip
"$BT/aapt2" link $DBG -I "$AJ" --manifest AndroidManifest.xml --java out/gen -o out/u.apk out/res.zip out/cfg.zip

javac -Xlint:deprecation -source 17 -target 17 -cp "$AJ" -d out/cls $(find src out/gen -name '*.java')
"$BT/d8" --release --min-api 31 --lib "$AJ" --output out/dex $(find out/cls -name '*.class')
(cd out/dex && zip -q ../u.apk classes.dex)
"$BT/zipalign" -f 4 out/u.apk out/a.apk

# ---- Sign APK
detect_alias() {
  local ks="$1"
  if [ -n "${HOSTNOTES_KEY_ALIAS:-}" ]; then
    printf '%s' "$HOSTNOTES_KEY_ALIAS"
    return
  fi
  keytool -list -keystore "$ks" -storepass:env KP 2>/dev/null \
    | awk -F',' '/PrivateKeyEntry/{print $1; exit}'
}

sign_with() {
  local ks="$1"
  local alias
  alias=$(detect_alias "$ks")
  [ -n "$alias" ] || die "Could not detect a PrivateKeyEntry alias in $ks (set HOSTNOTES_KEY_ALIAS)."
  "$BT/apksigner" sign --ks "$ks" --ks-key-alias "$alias" --ks-pass env:KP --out "out/$NAME.apk" out/a.apk
}

if [ -n "${HOSTNOTES_KEYSTORE:-}" ]; then
  [ -f "$HOSTNOTES_KEYSTORE" ] || die "HOSTNOTES_KEYSTORE file does not exist: $HOSTNOTES_KEYSTORE"
  [ -n "${HOSTNOTES_KEYSTORE_PASSWORD:-}" ] || die "HOSTNOTES_KEYSTORE is set, so HOSTNOTES_KEYSTORE_PASSWORD must also be set."
  KP="$HOSTNOTES_KEYSTORE_PASSWORD" sign_with "$HOSTNOTES_KEYSTORE"
elif [ -f ./sign.jks ] && command -v security >/dev/null 2>&1 && security find-generic-password -s notes-app-sign >/dev/null 2>&1; then
  KP="$(security find-generic-password -s notes-app-sign -w)" sign_with ./sign.jks
else
  DEBUG_KS=out/debug.keystore
  if [ ! -f "$DEBUG_KS" ]; then
    KP=android keytool -genkeypair -keystore "$DEBUG_KS" -alias debug -keyalg RSA -keysize 2048 \
      -validity 10000 -dname "CN=Hostnotes Debug" -storepass:env KP >/dev/null 2>&1
  fi
  KP=android HOSTNOTES_KEY_ALIAS=debug sign_with "$DEBUG_KS"
  echo "Note: signed with a generated local debug key ($DEBUG_KS). Set HOSTNOTES_KEYSTORE and HOSTNOTES_KEYSTORE_PASSWORD for release signing."
fi

"$BT/apksigner" verify --print-certs "out/$NAME.apk" | head -2
rm -rf out/cfg out/cfg.zip out/u.apk out/a.apk
ls -la "out/$NAME.apk"
