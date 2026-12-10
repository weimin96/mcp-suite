#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
CRATE="${ROOT}/crates/modra-cad-kernel"
MODE="${1:-build}"
OCCT_VERSION="8.0.2"
OCCT_TAG="V8_0_2"
OCCT_ARCHIVE_SHA256="4b3ecaa559cd4f772a8a763668ca692bf79a36b05c41e8871139eb8d4625de9c"
OCCT_ARCHIVE_URL="https://github.com/Open-Cascade-SAS/OCCT/archive/refs/tags/${OCCT_TAG}.tar.gz"
OCCT_SOURCE_NAME="OCCT-${OCCT_TAG#V}"

case "$MODE" in
  build|test|check) ;;
  *)
    echo "Usage: $0 [build|test|check]" >&2
    exit 2
    ;;
esac

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

verify_archive() {
  local archive="$1"
  local actual_sha256
  actual_sha256="$(sha256_file "$archive")"
  if [[ "$actual_sha256" != "$OCCT_ARCHIVE_SHA256" ]]; then
    echo "OCCT ${OCCT_VERSION} source checksum mismatch: ${archive}" >&2
    return 1
  fi
}

verify_source() {
  local source="$1"
  local version_file="${source}/adm/cmake/version.cmake"
  if [[ ! -f "${source}/CMakeLists.txt" || ! -f "$version_file" ]]; then
    echo "Expected an extracted OCCT source tree at ${source}" >&2
    return 1
  fi
  if ! { grep -Eq 'set \(OCC_VERSION_MAJOR 8[[:space:]]*\)' "$version_file" \
    && grep -Eq 'set \(OCC_VERSION_MINOR 0[[:space:]]*\)' "$version_file" \
    && grep -Eq 'set \(OCC_VERSION_MAINTENANCE 2[[:space:]]*\)' "$version_file"; }; then
    echo "Expected OCCT ${OCCT_VERSION} source at ${source}" >&2
    return 1
  fi
}

if [[ -n "${OCCT_SOURCE_DIR:-}" ]]; then
  verify_source "$OCCT_SOURCE_DIR"
  OCCT_SOURCE_DIR="$(cd "$OCCT_SOURCE_DIR" && pwd -P)"
else
  CACHE_ROOT="${MODRA_CACHE_DIR:-${XDG_CACHE_HOME:-${HOME}/.cache}/modra}"
  OCCT_CACHE="${CACHE_ROOT}/third-party/occt/${OCCT_VERSION}"
  mkdir -p "$OCCT_CACHE"
  OCCT_CACHE="$(cd "$OCCT_CACHE" && pwd -P)"
  OCCT_ARCHIVE="${OCCT_CACHE}/occt-${OCCT_VERSION}.tar.gz"
  OCCT_SOURCE_DIR="${OCCT_CACHE}/${OCCT_SOURCE_NAME}"

  if [[ ! -f "$OCCT_ARCHIVE" || ! -d "$OCCT_SOURCE_DIR" ]]; then
    staging="$(mktemp -d "${OCCT_CACHE}/.staging.XXXXXXXX")"
    trap 'rm -rf -- "$staging"' EXIT
  fi
  if [[ ! -f "$OCCT_ARCHIVE" ]]; then
    curl --fail --location --retry 3 "$OCCT_ARCHIVE_URL" --output "${staging}/source.tar.gz"
    verify_archive "${staging}/source.tar.gz"
    mv -f -- "${staging}/source.tar.gz" "$OCCT_ARCHIVE"
  fi
  verify_archive "$OCCT_ARCHIVE"
  if [[ ! -d "$OCCT_SOURCE_DIR" ]]; then
    tar -xzf "$OCCT_ARCHIVE" -C "$staging"
    verify_source "${staging}/${OCCT_SOURCE_NAME}"
    # Publish the extracted directory in one rename. A concurrent run may get there first.
    mv -n -- "${staging}/${OCCT_SOURCE_NAME}" "$OCCT_CACHE/" || [[ -d "$OCCT_SOURCE_DIR" ]]
  fi
  verify_source "$OCCT_SOURCE_DIR"
fi

# The bridge can also link a prebuilt module. These entry points build the pinned source.
unset OCCT_CAPI_LIB_DIR
export OCCT_SOURCE_DIR
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-${CRATE}/target/occt-${OCCT_VERSION}}"
cargo "$MODE" --manifest-path "${CRATE}/Cargo.toml" --locked --release
