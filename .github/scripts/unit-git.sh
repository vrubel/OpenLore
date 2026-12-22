#!/bin/sh
# The Debian 12 runner has Git 2.39. Unit tests exercise newer Git options
# and use check-attr --source in the real merge oracle.
set -eu

supports_unit_git() {
  "$1" --no-advice --no-lazy-fetch --attr-source HEAD --version &&
    "$1" check-attr --source=HEAD merge -- package.json
}

if supports_unit_git git >/dev/null 2>&1; then
  git --version
  exit 0
fi

# Build a local-only Git for the test fixtures. Keep checkout, dependency
# installation and the runner's system Git untouched.
dest=$(mktemp -d "${RUNNER_TEMP:?}/unit-git.XXXXXX")
archive=git-2.55.1.tar.xz
curl -fsSL --proto '=https' --proto-redir '=https' --retry 2 --max-time 150 \
  -o "$dest/$archive" "https://www.kernel.org/pub/software/scm/git/$archive"
printf '%s  %s\n' '7bc345dba23c9089fa71bcf4e793d13d204fdc99b96abc118b3a29c18159eb16' "$dest/$archive" | sha256sum -c -
tar -xJf "$dest/$archive" -C "$dest"
make -s -C "$dest/git-2.55.1" -j2 prefix="$dest/install" CFLAGS=-O1 \
  NO_RUST=YesPlease NO_GETTEXT=YesPlease NO_TCLTK=YesPlease \
  NO_CURL=YesPlease NO_OPENSSL=YesPlease NO_EXPAT=YesPlease install
supports_unit_git "$dest/install/bin/git"
printf '%s\n' "$dest/install/bin" >> "${GITHUB_PATH:?}"
