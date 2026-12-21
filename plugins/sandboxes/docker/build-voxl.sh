#!/usr/bin/env bash
# Linux host and sandbox image build. Keep the patched encoder private to voxl.
set -euo pipefail
script=$(realpath "$0")
root=${1:?Pass an install prefix}
mkdir -p "$root"
root=$(realpath "$root")
build=$(mktemp -d "$root/.voxl-build.XXXXXXXX")
trap 'rm -rf "$build"' EXIT
cd "$build"

version=0.4.1
x264=b35605ace3ddf7c1a5d67a2eb553f034aef41d55
curl -fsSL --retry 3 "https://codeload.github.com/tembo/voxl/tar.gz/refs/tags/v$version" -o voxl.tar.gz
curl -fsSL --retry 3 "https://codeload.github.com/mirror/x264/tar.gz/$x264" -o x264.tar.gz
sha256sum -c <<'SUMS'
e9b41fceee2d67b0c8148659adc01fd2bfeaba956e7d96d074d1eae474960406  voxl.tar.gz
cd71a7515b0e9a012e1ac9b1f8415bebcaf6fc97d4db32286642ac4c0fbe24f9  x264.tar.gz
SUMS
tar -xzf voxl.tar.gz
tar -xzf x264.tar.gz
(
  cd "x264-$x264"
  for change in ../voxl-*/patches/x264/*.patch; do patch --batch --fuzz=0 -p1 < "$change"; done
  ./configure --enable-static --enable-pic --disable-cli --disable-opencl --prefix="$build/encoder"
  make -j"${CARGO_BUILD_JOBS:-4}"
  make install
)
# Chromium replies before its renderer has processed dragover. Upstream's five
# immediate retries can all finish within 1 ms, without a single accepted drop.
patch --batch --fuzz=0 -p1 -d "voxl-$version" <<'PATCH'
--- a/src/xdnd.rs
+++ b/src/xdnd.rs
@@ -357,7 +357,10 @@
         None
     };
     // Chromium/Electron can reject the first position while evaluating dragover.
-    for _ in 0..5 {
+    for attempt in 0..5 {
+        if attempt > 0 {
+            std::thread::sleep(Duration::from_millis(16));
+        }
         if !send_xdnd_msg(&conn, target, proxy, atoms.xdnd_position, position) {
             break;
         }
PATCH
export PKG_CONFIG_PATH="$build/encoder/lib/pkgconfig${PKG_CONFIG_PATH:+:$PKG_CONFIG_PATH}" X264_STATIC=1
cargo install --locked --force --path "voxl-$version" --root "$root"
if ldd "$root/bin/voxl" | grep -q libx264; then echo 'Expected a private static x264' >&2; exit 1; fi
"$root/bin/voxl" --version | grep -F "$version"
docs="$root/share/doc/voxl"
mkdir -p "$docs"
cp "$script" "voxl-$version"/{LICENSE,Cargo.lock} "x264-$x264/COPYING" voxl.tar.gz x264.tar.gz "$docs/"
