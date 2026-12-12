#!/usr/bin/env bash
# Rebuild the private Apache-2.0 runtime from a clone of https://github.com/jdegoes/shem.
# Usage: vendor/package-shem.sh /path/to/shem
set -euo pipefail
umask 022
source_commit=8ed05d6e74f539d81910d100f3ca3e53e034d964
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
git -C "${1:?expected a local Shem checkout}" archive "$source_commit" LICENSE shem | tar -xf - -C "$work"
(
  cd "$work/shem"
  npm ci --ignore-scripts
  npm run build
)
mkdir "$work/package"
cp -R "$work/shem/dist/src" "$work/LICENSE" "$work/package/"
cat > "$work/package/package.json" <<'JSON'
{"name":"shem","version":"0.0.0-8ed05d6","license":"Apache-2.0","type":"module","peerDependencies":{"effect":"^4.0.0"},"exports":{".":"./src/shem/index.js","./provider":"./src/shem/Provider.js","./core":"./src/shem/core.js"}}
JSON
tar --sort=name --mtime=@0 --owner=0 --group=0 -czf "$(dirname "$0")/shem-0.0.0-8ed05d6.tgz" -C "$work" package
