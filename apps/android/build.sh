#!/bin/bash
set -euo pipefail
umask 077
cd "$(dirname "$0")"
D="${HER_HOME:-$HOME/.her}/voice"
export JAVA_HOME="${JAVA_HOME:-/Applications/Android Studio.app/Contents/jbr/Contents/Home}"
sdk="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
export PATH="$JAVA_HOME/bin:$sdk/build-tools/36.0.0:$PATH"
lib="$sdk/platforms/android-36/android.jar"
out=$(mktemp -d)
host=$(node -p 'require(process.argv[1]).host' "$D/config.json")
fetch() {
  jar="$D/${1##*/}.jar"
  test -e "$jar" || curl -fsSL "https://repo.maven.apache.org/maven2/com/squareup/$1.jar" -o "$jar"
  echo "$2  $jar" | shasum -a 256 -c -
}
fetch okhttp3/okhttp/3.14.9/okhttp-3.14.9 2570fab55515cbf881d7a4ceef49fc515490bc027057e666776a2832465aeca0
fetch okio/okio/1.17.2/okio-1.17.2 f80ce42d2ffac47ad4c47e1d6f980d604d247ceb1a886705cf4581ab0c9fe2b8
cp -R res "$out/"
markdown=()
commonmark(){
  local file="$1-0.24.0.jar"
  if [[ ! -f "$D/$file" ]]; then
    curl -fsSL --retry 2 "https://repo.maven.apache.org/maven2/org/commonmark/$1/0.24.0/$file" -o "$out/$file"
    echo "$2  $out/$file" | shasum -a 256 -c -
    mv "$out/$file" "$D/$file"
  fi
  echo "$2  $D/$file" | shasum -a 256 -c -
  markdown+=("$D/$file")
}
commonmark commonmark 679338e0b7fc15c02d275d598654b01a149893bc28a87992e90123c8d06af25b
commonmark commonmark-ext-gfm-tables b54dc332f931e6d07c2766144c087b08f3693677e368151a67020b4e95bb4b99
commonmark commonmark-ext-gfm-strikethrough 7385cb637f04dc4cbda4ddca9c2fcd2af7ac536a50e4c8d2c77f4748bb14bf41
mdcp=$(IFS=:; echo "${markdown[*]}")
mkdir -p "$out/res/drawable-nodpi"
brain="${HER_BRAIN:-$HOME/brain}"
portrait="${COMPANION_PORTRAIT:-$brain/companion/portrait.png}"
if [[ -f "$portrait" ]]; then
  cp "$portrait" "$out/res/drawable-nodpi/portrait.png"
else
  cp res/drawable/companion.xml "$out/res/drawable/portrait.xml"
fi
name=$(node -e 'const fs=require("node:fs"),p=process.argv[1]; const name=fs.existsSync(p)?JSON.parse(fs.readFileSync(p)).name:""; process.stdout.write(Buffer.from(name?.trim()||"her").toString("base64"))' "$brain/companion/card.json")
mkdir -p "$out/res/xml" "$out/classes"
if [[ -n "${HER_CLOUD_IP:-}" ]]; then
  [[ "$HER_CLOUD_IP" =~ ^[0-9.]+$ ]]
  mkdir -p "$out/res/raw"
  cp "${HER_CLOUD_CERT:?missing public certificate}" "$out/res/raw/edge.pem"
  printf '%s\n' '<network-security-config><base-config cleartextTrafficPermitted="false"><trust-anchors><certificates src="@raw/edge"/></trust-anchors></base-config></network-security-config>' > "$out/res/xml/network.xml"
  echo "package org.example.companion; class Endpoint {static final String NAME=new String(android.util.Base64.decode(\"$name\",0),java.nio.charset.StandardCharsets.UTF_8);static final String URL=\"wss://$HER_CLOUD_IP/call\";}" > "$out/Endpoint.java"
else
echo "<network-security-config><base-config cleartextTrafficPermitted=\"false\"/><domain-config cleartextTrafficPermitted=\"true\"><domain>$host</domain></domain-config></network-security-config>" > "$out/res/xml/network.xml"
port=$(node -p 'require(process.argv[1]).port' "$D/config.json")
echo "package org.example.companion; class Endpoint {static final String NAME=new String(android.util.Base64.decode(\"$name\",0),java.nio.charset.StandardCharsets.UTF_8);static final String URL=\"ws://$host:$port/call\";}" > "$out/Endpoint.java"
fi
aapt2 compile --dir "$out/res" -o "$out/res.zip"
aapt2 link -I "$lib" --manifest AndroidManifest.xml --java "$out" -o "$out/base.apk" "$out/res.zip"
http="$D/okhttp-3.14.9.jar"
io="$D/okio-1.17.2.jar"
javac --release 8 -cp "$lib:$http:$io:$mdcp" -d "$out/classes" "$out/Endpoint.java" "$out/org/example/companion/R.java" *.java ../../src/tools/mobile/android/*.java
cd "$out"
jar cf app.jar -C classes .
d8 --min-api 31 --lib "$lib" --output . app.jar "$http" "$io" "${markdown[@]}"
# d8 emits bytecode only. CommonMark reads its entity table via the class loader.
unzip -q "${markdown[0]}" org/commonmark/internal/util/entities.txt META-INF/LICENSE.txt
mv META-INF/LICENSE.txt META-INF/commonmark-LICENSE.txt
zip -q base.apk org/commonmark/internal/util/entities.txt META-INF/commonmark-LICENSE.txt
zip -q base.apk classes*.dex
zipalign -f 4 base.apk aligned.apk
if [[ ! -e "$D/android.jks" ]]; then
  openssl rand -hex 32 > "$D/sign.pass"
  keytool -genkeypair -alias companion -keystore "$D/android.jks" -storepass:file "$D/sign.pass" -keyalg RSA -keysize 3072 -validity 10000 -dname CN=Companion
fi
apksigner sign --ks "$D/android.jks" --ks-pass "file:$D/sign.pass" --out Companion.apk aligned.apk
apksigner verify Companion.apk
cp Companion.apk "$D/Companion.apk.new"
mv "$D/Companion.apk.new" "$D/Companion.apk"
