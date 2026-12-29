#!/bin/bash
# Nightly backup of OpenDeck's database and files, kept for 14 days. The database copy is
# made with SQLite's own backup so it is consistent while OpenDeck runs.
set -euo pipefail
DATA=/opt/opendeck/data
OUT=/var/backups/opendeck
STAMP=$(date +%Y%m%d-%H%M)
mkdir -p "$OUT"; chmod 700 "$OUT"
TMP=$(mktemp -d)
sqlite3 "$DATA/opendeck.sqlite" ".backup '$TMP/opendeck.sqlite'"
tar -C "$DATA" --exclude=./opendeck.sqlite --exclude='./opendeck.sqlite-*' --exclude=./logs -czf "$TMP/files.tgz" .
tar -C "$TMP" -czf "$OUT/opendeck-$STAMP.tgz" opendeck.sqlite files.tgz
chmod 600 "$OUT/opendeck-$STAMP.tgz"
rm -rf "$TMP"
find "$OUT" -name 'opendeck-*.tgz' -mtime +14 -delete
