#!/bin/sh
set -eu

if [ -f /usr/local/lib/bb-sandbox/image-tools.sh ]; then
  . /usr/local/lib/bb-sandbox/image-tools.sh
else
  # Older machines have no image selection; retain their existing harness policy.
  bb_image_has() { [ "${BB_IMAGE_TOOLS+x}" != x ] || case ",${BB_IMAGE_TOOLS}," in *",$1,"*) return 0 ;; *) return 1 ;; esac; }
fi
PI_VERSION="${PI_VERSION:-1.7.0}"
PRIME_AGENT_VERSION="${PRIME_AGENT_VERSION:-0.10.5}"
AGY_VERSION="${AGY_VERSION:-1.6.1}"
# Release owner supplies the commit containing all three adapters before rollout.
ADAPTERS_REF="${ADAPTERS_REF:-767333e2c1f8f87154e1c64c8928bdf87d8d0d95}"
P="${BB_HARNESS_PREFIX:-/usr/local}"
export PATH="$P/bin:$PATH"
install -d -m 755 "$P/bin"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

if bb_image_has pi; then
if [ "$(pi --version 2>/dev/null || true)" != "$PI_VERSION" ]; then
  # An interrupted install leaves these behind, and npm then fails with ENOTEMPTY.
  rm -rf "$P/lib/node_modules/@earendil-works/pi-coding-agent"
  find "$P/lib/node_modules/@earendil-works" -maxdepth 1 -type d -name ".pi-coding-agent-*" -exec rm -rf {} + 2>/dev/null || true
  npm install --global --force --prefix "$P" --ignore-scripts "@earendil-works/pi-coding-agent@$PI_VERSION"
fi

fi
if bb_image_has prime-agent; then
if [ "$(prime-agent --version 2>/dev/null | awk '{print $NF; exit}')" != "$PRIME_AGENT_VERSION" ]; then
  glibc="$(getconf GNU_LIBC_VERSION | awk '{print $2}')"
  [ "$(printf '%s\n' 2.35 "$glibc" | sort -V | head -n1)" = 2.35 ] || {
    echo 'Prime Agent requires glibc >= 2.35' >&2; exit 1;
  }
  case "$(uname -m)" in
    x86_64) arch=x64; sum="${AGY_SHA256_X64:-}" ;;
    aarch64|arm64) arch=arm64; sum="${AGY_SHA256_ARM64:-}" ;;
    *) echo 'Unsupported Prime Agent architecture' >&2; exit 1 ;;
  esac
  asset="prime-agent-$PRIME_AGENT_VERSION-linux-$arch.tar.gz"
  base="https://github.com/PrimeIntellect-ai/prime-agent/releases/download/v$PRIME_AGENT_VERSION"
  curl -fsSL --retry 5 "$base/$asset" -o "$work/$asset"
  curl -fsSL --retry 5 "$base/SHA256SUMS" -o "$work/sums"
  sum="$(awk -v asset="$asset" '$2 == asset || $2 == "*" asset {print $1}' "$work/sums")"
  [ -n "$sum" ] || { echo "No Prime Agent checksum for $asset" >&2; exit 1; }
  printf '%s  %s\n' "$sum" "$work/$asset" | sha256sum --check --status
  mkdir "$work/prime"
  tar -xzf "$work/$asset" -C "$work/prime"
  PRIME_AGENT_RUST_PREFIX="$P" PRIME_AGENT_VERSION="$PRIME_AGENT_VERSION" \
    sh "$work/prime/install.sh" --archive "$work/$asset"
fi

fi

# Hash the executable bytes, not a package version shared by different commits.
need_adapters=
for name in fx-acp nanocodex-acp prime-agent-acp; do
  bb_image_has "$name" || continue
  case "$name" in
    fx-acp) expected="${FX_ACP_SHA256:-}" ;;
    nanocodex-acp) expected="${NANOCODEX_ACP_SHA256:-}" ;;
    prime-agent-acp) expected="${PRIME_AGENT_ACP_SHA256:-}" ;;
  esac
  binary="$(command -v "$name" || true)"
  current=
  [ -z "$binary" ] || current="$(sha256sum "$binary" | cut -d' ' -f1)"
  [ -n "$expected" ] && [ "$current" = "$expected" ] || need_adapters=1
done
if [ -n "$need_adapters" ]; then
  printf '%s' "$ADAPTERS_REF" | grep -Eq '^[0-9a-f]{40}$' || {
    echo 'ADAPTERS_REF must be the immutable oh-my-bb commit containing all adapters' >&2; exit 1;
  }
  curl -fsSL --retry 5 "https://codeload.github.com/hemaaanth/oh-my-bb/tar.gz/$ADAPTERS_REF" -o "$work/adapters.tar.gz"
  tar -xzf "$work/adapters.tar.gz" -C "$work"
  for name in fx-acp nanocodex-acp prime-agent-acp; do
  bb_image_has "$name" || continue
    package="$work/oh-my-bb-$ADAPTERS_REF/agents/$name"
    npm pack "$package" --pack-destination "$work" --ignore-scripts >/dev/null
    archive="$(node -e 'const p=require(process.argv[1]);console.log(p.name.replace("@", "").replace("/", "-")+"-"+p.version+".tgz")' "$package/package.json")"
    # An interrupted install leaves these behind, and npm then fails with ENOTEMPTY.
    rm -rf "$P/lib/node_modules/$name"
    find "$P/lib/node_modules" -maxdepth 1 -type d -name ".$name-*" -exec rm -rf {} + 2>/dev/null || true
    npm install --global --force --prefix "$P" --ignore-scripts "$work/$archive"
  done
fi
for name in fx-acp nanocodex-acp prime-agent-acp; do
  bb_image_has "$name" || continue
  case "$name" in
    fx-acp) expected="${FX_ACP_SHA256:-}" ;;
    nanocodex-acp) expected="${NANOCODEX_ACP_SHA256:-}" ;;
    prime-agent-acp) expected="${PRIME_AGENT_ACP_SHA256:-}" ;;
  esac
  [ -z "$expected" ] || printf '%s  %s\n' "$expected" "$(command -v "$name")" | sha256sum --check --status
done

# Antigravity runs as Google's own unmodified CLI (agy acp), like Claude Code.
# Its terms forbid proxying its sign-in, so it never goes through the gateway.
if bb_image_has agy; then
if [ "$(agy --version 2>/dev/null | awk '{print $NF; exit}')" != "$AGY_VERSION" ]; then
  case "$(uname -m)" in
    x86_64) arch=x64; sum="${AGY_SHA256_X64:-}" ;;
    aarch64|arm64) arch=arm64; sum="${AGY_SHA256_ARM64:-}" ;;
    *) echo 'Unsupported Antigravity CLI architecture' >&2; exit 1 ;;
  esac
  printf '%s' "$AGY_VERSION" | grep -Eq '^[0-9]+[.][0-9]+[.][0-9]+$' || {
    echo "Refusing unexpected Antigravity CLI version $AGY_VERSION" >&2; exit 1;
  }
  asset="agy_cli_linux_$arch.tar.gz"
  repo="google-antigravity/antigravity-cli"
  # Google publishes no checksum file. GitHub records each asset's SHA-256.
  # The plugin passes it in, because anonymous GitHub API calls share one
  # 60/hour limit per egress IP. Read it here only for a plain image build.
  if [ -z "$sum" ]; then
    curl -fsSL --retry 5 -H 'Accept: application/vnd.github+json' \
      "https://api.github.com/repos/$repo/releases/tags/$AGY_VERSION" -o "$work/agy-release.json"
    sum="$(node -e '
      const release = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
      const digest = release.assets?.find(asset => asset.name === process.argv[2])?.digest ?? "";
      if (/^sha256:[0-9a-f]{64}$/.test(digest)) console.log(digest.slice(7));
    ' "$work/agy-release.json" "$asset")"
  fi
  printf '%s' "$sum" | grep -Eq '^[0-9a-f]{64}$' || { echo "No Antigravity CLI checksum for $asset" >&2; exit 1; }
  curl -fsSL --retry 5 "https://github.com/$repo/releases/download/$AGY_VERSION/$asset" -o "$work/$asset"
  printf '%s  %s\n' "$sum" "$work/$asset" | sha256sum --check --status
  mkdir "$work/agy"
  tar -xzf "$work/$asset" -C "$work/agy" antigravity
  rm -f "$work/$asset"
  chmod 755 "$work/agy/antigravity"
  mv -f "$work/agy/antigravity" "$P/bin/antigravity"
  ln -sf antigravity "$P/bin/agy"
fi
fi
