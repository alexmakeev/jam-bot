#!/bin/bash
set -euo pipefail
umask 077
if [[ $# -lt 2 || $# -gt 3 ]]; then
  echo "Usage: $0 OWNER/REPO IMAGE_FOR_ISOLATED_TESTS [node-strip|typescript-build]" >&2; exit 2
fi
repo=$1
image=$(docker image inspect --format '{{.Id}}' "$2")
recipe=${3:-node-strip}
dir="$HOME/Library/Application Support/JAM-Bot/profile-broker"
label=local.jam-bot.profile-broker
domain="gui/$(id -u)"
if [[ -e "$dir/profile-broker.mjs" || -e "$dir/config.json" ]]; then
  status=0
  launchctl print "$domain/$label" >/dev/null 2>&1 || status=$?
  case "$status" in
    113) ;;
    0) echo "Drain the publisher and unload $domain/$label before replacing its files." >&2; exit 1 ;;
    *) echo "Cannot determine publisher state for $domain/$label (launchctl exit $status)." >&2; exit 1 ;;
  esac
fi
[[ "$recipe" == node-strip || "$recipe" == typescript-build ]]
[[ "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]
docker image inspect "$image" >/dev/null
gh api "repos/$repo" --jq '.permissions.push' | grep -qx true
exchange="$HOME/.jam-bot/profile-exchange"
plist="$HOME/Library/LaunchAgents/$label.plist"
mkdir -p "$dir" "$exchange" "$HOME/Library/LaunchAgents" "$HOME/Library/Logs/JAM-Bot"
src=$(cd "$(dirname "$0")/../.." && pwd)
(cd "$src" && npm run build)
node "$src/scripts/install-publisher-layout.mjs" "$src" "$src/dist/src" "$dir" "$dir/../ci-onboarding" 0700
node --input-type=module - "$dir" "$repo" "$image" "$recipe" <<'NODE'
import {readFileSync,writeFileSync,renameSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';
const [dir,repo,image,recipe]=process.argv.slice(2);
const {projectRecipes}=await import(pathToFileURL(dir+'/profile-recipes.mjs'));
const file=dir+'/config.json';
let projects={},config={};
try { config=JSON.parse(readFileSync(file,'utf8')); projects=projectRecipes(config); } catch(error) { if(error.code!=='ENOENT') throw error; }
projects[repo]={...projects[repo],image,recipe};
const tmp=file+'.'+randomUUID()+'.tmp';
writeFileSync(tmp,JSON.stringify({...config,projects},null,2)+'\n',{flag:'wx',mode:0o600});
renameSync(tmp,file);
NODE
plutil -create xml1 "$plist"
plutil -insert Label -string "$label" "$plist"
plutil -insert ProgramArguments -array "$plist"
plutil -insert ProgramArguments.0 -string "$(command -v node)" "$plist"
plutil -insert ProgramArguments.1 -string "$dir/profile-broker.mjs" "$plist"
plutil -insert ProgramArguments.2 -string "$exchange" "$plist"
plutil -insert ProgramArguments.3 -string "$dir/config.json" "$plist"
plutil -insert EnvironmentVariables -dictionary "$plist"
plutil -insert EnvironmentVariables.PATH -string '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin' "$plist"
plutil -insert RunAtLoad -bool true "$plist"
plutil -insert StartInterval -integer 4 "$plist"
plutil -insert StandardErrorPath -string "$HOME/Library/Logs/JAM-Bot/profile-broker.log" "$plist"
launchctl bootstrap "$domain" "$plist"
