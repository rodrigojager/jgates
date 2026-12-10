#!/bin/sh
# Update the affected dependencies in the bundled Salesforce CLI npm tree.
set -eu

modules="$1/node_modules"
cli_modules="$modules/@salesforce/cli/node_modules"
downloads=$(mktemp -d)
trap 'rm -rf "$downloads"' EXIT

fetch https://registry.npmjs.org/cross-spawn/-/cross-spawn-7.1.0.tgz \
  fcf1d4215d71fe164ba4937c2a6c95d9a6244fca65978463439f539a1c242fff41e0774eb65050da9a2cea207671f551ce91879371d79516bcb1d558acf8c863 \
  "$downloads/cross-spawn.tgz"
fetch https://registry.npmjs.org/websocket-driver/-/websocket-driver-0.8.0.tgz \
  ba98e3582a3fd59cac759deb32f5d750393d3e66d89defb0483d6defc1c0bc8be3991f9abdd6b432c2d686d927e4f5bc1eddf8117861585e8eb1e589f274c696 \
  "$downloads/websocket-driver.tgz"
fetch https://registry.npmjs.org/websocket-extensions/-/websocket-extensions-0.2.0.tgz \
  bd06934e00c383096bade209029ae49e59ef12d64c3317cbaa8c724189d63bc760733daa23340dcac0a9c0e7a4cfc92a2efceb67475c68bf617a367ed80b3308 \
  "$downloads/websocket-extensions.tgz"

replace_package() {
  target="$1"
  archive="$2"
  if [ ! -f "$target/package.json" ]; then
    echo "Salesforce CLI no longer ships the expected package at $target" >&2
    exit 1
  fi
  rm -rf "$target"
  mkdir -p "$target"
  tar -xzf "$downloads/$archive.tgz" --strip-components=1 --no-same-owner -C "$target"
}

replace_package "$modules/cross-spawn" cross-spawn
replace_package "$cli_modules/cross-spawn" cross-spawn
replace_package "$cli_modules/websocket-driver" websocket-driver
replace_package "$cli_modules/websocket-extensions" websocket-extensions
