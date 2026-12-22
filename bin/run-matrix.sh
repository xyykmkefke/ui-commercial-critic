#!/usr/bin/env bash
set -u
cd "C:/Users/ASUS/Desktop/git sample/ui-commercial-critic" || exit 1
EXE="C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"
OUT="C:/Users/ASUS/Desktop/git sample/frontend-opt/evidence/blindspot-20261223"
R="C:/Users/ASUS/Desktop/git sample/.repos"

run() {
  local repo="$1"; shift
  local target="$1"; shift
  node bin/probe.mjs "$target" --executable "$EXE" -o "$OUT/$repo" "$@" >"$OUT/$repo/$(echo "$@" | tr ' /' '__').log" 2>&1
  echo "[done] $repo $*"
}

for repo in bangumi-anime-library galgame-library light-novel-library; do
  mkdir -p "$OUT/$repo"
done
mkdir -p "$OUT/cs2-schedule" "$OUT/cyber-egg-memo"

run bangumi-anime-library "$R/bangumi-anime-library" --color-scheme light --tag light
run bangumi-anime-library "$R/bangumi-anime-library" --color-scheme dark --seed seeds/bangumi-fav3.json --tag dark-seeded

run galgame-library "$R/galgame-library" --color-scheme light --tag light
run galgame-library "$R/galgame-library" --color-scheme dark --seed seeds/galgame-fav3.json --tag dark-seeded

run light-novel-library "$R/light-novel-library" --color-scheme light --tag light
run light-novel-library "$R/light-novel-library" --color-scheme dark --seed seeds/ln-fav3.json --tag dark-seeded

run cs2-schedule "$R/cs2-schedule" --color-scheme light --tag light
run cs2-schedule "$R/cs2-schedule" --color-scheme dark --tag dark

run cyber-egg-memo "$R/cyber-egg-memo/dist" --color-scheme light --tag light
run cyber-egg-memo "$R/cyber-egg-memo/dist" --color-scheme dark --seed seeds/cyber-3offers.json --tag dark-seeded

echo "[all done]"
