#!/bin/sh
set -eu

REPO="${NEON_UPDATE_REPO:-alexanderfrey/neon-relay}"
INSTALL_DIR="${NEON_INSTALL_DIR:-$HOME/.local/bin}"
VERSION="${NEON_VERSION:-latest}"

OS="$(uname -s)"
ARCH="$(uname -m)"

case "$OS" in
  Darwin) OS_NAME="darwin" ;;
  Linux)  OS_NAME="linux" ;;
  *)
    echo "Unsupported OS: $OS" >&2
    exit 1
    ;;
esac

case "$ARCH" in
  arm64|aarch64) ARCH_NAME="arm64" ;;
  x86_64|amd64)  ARCH_NAME="x64" ;;
  *)
    echo "Unsupported architecture: $ARCH" >&2
    exit 1
    ;;
esac

ASSET="neon-${OS_NAME}-${ARCH_NAME}"

if [ "$VERSION" = "latest" ]; then
  EFFECTIVE_URL="$(curl -fsSLI -o /dev/null -w '%{url_effective}' "https://github.com/${REPO}/releases/latest" 2>/dev/null || true)"
  RESOLVED_TAG="${EFFECTIVE_URL##*/}"
  if [ -n "$RESOLVED_TAG" ] && [ "$RESOLVED_TAG" != "latest" ] && [ "$RESOLVED_TAG" != "releases" ]; then
    TAG="$RESOLVED_TAG"
    VERSION="$TAG"
    BASE_URL="https://github.com/${REPO}/releases/download/${TAG}"
  else
    BASE_URL="https://github.com/${REPO}/releases/latest/download"
  fi
else
  case "$VERSION" in
    v*) TAG="$VERSION" ;;
    *)  TAG="v$VERSION" ;;
  esac
  BASE_URL="https://github.com/${REPO}/releases/download/${TAG}"
fi

TMP_DIR="$(mktemp -d)"
STAGED_BIN=""
cleanup() {
  rm -rf "$TMP_DIR"
  if [ -n "$STAGED_BIN" ] && [ -e "$STAGED_BIN" ]; then
    rm -f "$STAGED_BIN"
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

DL_ASSET="$ASSET"
COMPRESSED=0

if command -v gzip >/dev/null 2>&1 && curl -fsSLI "${BASE_URL}/${ASSET}.gz" >/dev/null 2>&1; then
  DL_ASSET="${ASSET}.gz"
  COMPRESSED=1
fi

echo "Downloading ${DL_ASSET} from ${REPO} (${VERSION})..."
if ! curl -fSL --progress-bar "${BASE_URL}/${DL_ASSET}" -o "${TMP_DIR}/${DL_ASSET}"; then
  echo "Failed to download ${DL_ASSET} from ${BASE_URL}/${DL_ASSET}." >&2
  echo "Check https://github.com/${REPO}/releases or install via npm:" >&2
  echo "  npm install -g github:${REPO}" >&2
  exit 1
fi

if ! curl -fsSL "${BASE_URL}/SHA256SUMS.txt" -o "${TMP_DIR}/SHA256SUMS.txt"; then
  echo "Failed to download SHA256SUMS.txt from ${BASE_URL}/SHA256SUMS.txt." >&2
  exit 1
fi

EXPECTED_HASH="$(awk -v name="$DL_ASSET" '$2 == name || $2 == "*" name { print $1; exit }' "${TMP_DIR}/SHA256SUMS.txt")"
if [ -z "$EXPECTED_HASH" ]; then
  echo "Checksum for ${DL_ASSET} not found in SHA256SUMS.txt" >&2
  exit 1
fi

if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL_HASH="$(sha256sum "${TMP_DIR}/${DL_ASSET}" | awk '{ print $1 }')"
elif command -v shasum >/dev/null 2>&1; then
  ACTUAL_HASH="$(shasum -a 256 "${TMP_DIR}/${DL_ASSET}" | awk '{ print $1 }')"
else
  echo "Neither sha256sum nor shasum found; cannot verify download." >&2
  exit 1
fi

if [ "$ACTUAL_HASH" != "$EXPECTED_HASH" ]; then
  echo "SHA-256 mismatch for ${DL_ASSET}!" >&2
  echo "  expected: ${EXPECTED_HASH}" >&2
  echo "  actual:   ${ACTUAL_HASH}" >&2
  exit 1
fi

if [ "$COMPRESSED" -eq 1 ]; then
  echo "Extracting ${ASSET}..."
  gzip -dc "${TMP_DIR}/${DL_ASSET}" > "${TMP_DIR}/${ASSET}"
fi

mkdir -p "$INSTALL_DIR"
STAGED_BIN="${INSTALL_DIR}/.neon.tmp.$$"
cp "${TMP_DIR}/${ASSET}" "$STAGED_BIN"
chmod 755 "$STAGED_BIN"
mv -f "$STAGED_BIN" "${INSTALL_DIR}/neon"
STAGED_BIN=""

INSTALLED_VERSION="$("${INSTALL_DIR}/neon" --version 2>/dev/null || echo "neon")"
echo "Installed ${INSTALLED_VERSION} to ${INSTALL_DIR}/neon"

case ":${PATH}:" in
  *":${INSTALL_DIR}:"*) ;;
  *)
    echo ""
    echo "Add ${INSTALL_DIR} to your PATH:"
    echo "  export PATH=\"${INSTALL_DIR}:\$PATH\""
    ;;
esac
