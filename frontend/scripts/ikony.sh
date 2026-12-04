#!/bin/bash
# Ikony aplikacji z tego samego rysunku co src/components/Brand.jsx (otwarty pierścień + litera marki).
#   bash frontend/scripts/ikony.sh   → frontend/public/fit-icon-*.png, fit-favicon.png
# Wymaga: rsvg-convert (apt install librsvg2-bin). Pod klienta zmień KOLOR (i ewentualnie LITERA_PATH).
set -e
KOLOR="${KOLOR:-#4F6BED}"
TLO="${TLO:-#0b0b0d}"
LITERA_PATH='<path d="M26 45V20h15"/><path d="M26 32.5h11"/>'   # „F”
OUT="$(dirname "$0")/../public"
mark() { # $1 = skala
  cat <<SVG
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <rect width="64" height="64" fill="$TLO"/>
  <g transform="translate(32 32) scale($1) translate(-32 -32)">
    <circle cx="32" cy="32" r="26" fill="none" stroke="#e9e9e9" stroke-width="5.5" stroke-linecap="round" stroke-dasharray="122.5 163.4" transform="rotate(-90 32 32)"/>
    <g fill="none" stroke="$KOLOR" stroke-width="7.5" stroke-linecap="round" stroke-linejoin="round">$LITERA_PATH</g>
  </g></svg>
SVG
}
for spec in fit-icon-180:180:0.72 fit-icon-192:192:0.72 fit-icon-512:512:0.72 fit-icon-maskable-512:512:0.56 fit-favicon:64:0.86; do
  IFS=: read -r name size scale <<<"$spec"
  mark "$scale" | rsvg-convert -w "$size" -h "$size" -o "$OUT/$name.png"
done
echo "ikony zapisane w $OUT"
