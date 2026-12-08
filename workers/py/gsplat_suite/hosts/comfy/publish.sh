#!/bin/bash
# publish.sh [MESSAGE]: push splat-stages/ (this folder's ComfyUI node package) to its install repository on the LAN git host,
# git://192.168.1.9/comfy-splat-stages.git, which the Strix Halos' ComfyUI spec installs from (ComfyUI specs take nodes only
# from git URLs). The files here are the source; the repository holds copies, one commit per publish. Then, at an idle point:
#   ~/server-access/strix-halo/comfy: re-lock main (the node's commit in main.lock.json), commit, push
#   ~/server-access/strix-halo/provision den-nimo den-m5    (restarts each Halo's ComfyUI when its install changed)
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd); URL=git://192.168.1.9/comfy-splat-stages.git; T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
git clone -q $URL $T/repo 2>/dev/null || { git init -q -b main $T/repo; git -C $T/repo remote add origin $URL; }
find $T/repo -mindepth 1 -maxdepth 1 ! -name .git -exec rm -rf {} +
cp $HERE/splat-stages/__init__.py $HERE/splat-stages/splat_stage_nodes.py $HERE/splat-stages/config.default.json $T/repo/
cp $HERE/splat-stages/README.md $T/repo/README.md
printf 'config.json\n__pycache__/\n' > $T/repo/.gitignore
SRC=$(git -C $HERE log -1 --format=%h -- splat-stages 2>/dev/null || echo uncommitted)
git -C $T/repo add -A
if git -C $T/repo diff --cached --quiet; then echo "no change"; else
  git -C $T/repo -c user.name="$(git -C $HERE config user.name)" -c user.email="$(git -C $HERE config user.email)" \
    commit -q -m "${1:-splat-stages from rusty-dagger $SRC}"
  git -C $T/repo push -q origin HEAD:main
fi
git -C $T/repo log -1 --format='%H %s'
