#!/bin/sh
# Build only from an operator-provisioned pinned TinyASR source tree; never download.
set -eu
PIN=c2e03f26442ab2e4b9e14c3919a85eede2f86d84
if [ "$#" -ne 2 ]; then
  echo "Usage: build.sh /absolute/path/to/tinyasr-source /absolute/path/to/worker" >&2
  exit 2
fi
SOURCE="$1"
OUT="$2"
case "$SOURCE:$OUT" in /*:/*) ;; *) echo "Use absolute paths." >&2; exit 2 ;; esac
[ "$(git -C "$SOURCE" rev-parse HEAD)" = "$PIN" ] || { echo "Wrong TinyASR revision." >&2; exit 2; }
[ -z "$(git -C "$SOURCE" status --porcelain --untracked-files=no -- src include Cargo.toml)" ] ||
  { echo "TinyASR source files are modified." >&2; exit 2; }
DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
# Upstream has no external Rust dependencies.
(cd "$SOURCE" && cargo build --release --offline --features c-api)
case "$(uname -s)" in
  Darwin) LIBS="-lm -lpthread -ldl -framework Security -framework CoreFoundation" ;;
  Linux) LIBS="-lm -lpthread -ldl -lrt -lutil" ;;
  *) echo "Unsupported native build platform." >&2; exit 2 ;;
esac
# LIBS is an explicit platform constant, intentionally split.
"${CC:-cc}" -std=c11 -O2 -Wall -Wextra -Werror -I "$SOURCE/include" \
  "-DTINYASR_PIN=\"$PIN\"" "$DIR/worker.c" "$SOURCE/target/release/libtinyasr.a" $LIBS -o "$OUT"
"$OUT" --version
