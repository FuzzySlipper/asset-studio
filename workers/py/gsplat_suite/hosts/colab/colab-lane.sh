#!/bin/bash
# colab-lane.sh SESSION ALIAS:ID... : bake characters on a Colab runtime (Patch 2026-11-25). Builds the env once (setup.sh on the first alias),
# then r1, bound, graft, walk for each ALIAS:ID - in turn when SESSION is "bake" (the L4), side by side otherwise (one big card,
# one alias per character). Times per step in SESSION.tsv; stops the runtime when every character is done.
SES=$1; shift
C="${DAGGER_CHAR_ROOT:-$PWD/local/art/generated/people/dagger-characters}"
export ASSET_STUDIO_CHARS_ROOT="${ASSET_STUDIO_CHARS_ROOT:-$C}"   # static-npc finds characters there (else under the cwd, which is this repo:
                                                              # with DAGGER_CHAR_ROOT alone every bake met an empty npc.json, so gpu-lab, and refused; 2026-12-10)
REPO="${ASSET_STUDIO_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../../.." && pwd)}"
cd "$REPO"
S=workers/py/gsplat_suite/static-npc/static-npc
D=${LANE_LOGS:-$HOME/.local/state/colab-lanes}; mkdir -p $D   # SESSION.log, SESSION.tsv (seconds per step), ID-colab.log
# STEPS (default "r1 bound graft walk") picks the steps: STEPS=r1 for a creature. A failed setup stops the lane (no tools on the runtime).
# STEPS="bake bound graft walk" (or bake:STAGE to resume) runs the whole bake here too, Solv3R and round 0 included (Patch 2026-11-28:
# splat training next to the lab's ComfyUI crashed the lab twice; the lab is for ComfyUI only for now, so the lab does the clip alone).
T=$D/$SES.tsv
first=${1%%:*}
t0=$(date +%s); echo "== setup $first $(date +%T)" >> $D/$SES.log
# The first connection creates the runtime and now and then fails with nothing printed (creature-007, 2026-11-27): close the
# ssh master and try again, three tries in all. Create the runtime first with the alias's own proxy command (stdin closed: it
# returns once the session is READY): bake3 failed all three tries on every lane of 2026-11-29 while creating, then connected at once.
pc=$(ssh -G $first 2>/dev/null | sed -n 's/^proxycommand //p')
case "$pc" in *"colab ssh"*) timeout 600 bash -c "$pc" < /dev/null > /dev/null 2>> $D/$SES.log ;; esac
for try in 1 2 3; do
  workers/py/gsplat_suite/hosts/runpod/setup.sh $first >> $D/$SES.log 2>&1 && break
  echo "!! setup try $try failed (rc $?) $(date +%T)" >> $D/$SES.log; ssh -O exit $first >> $D/$SES.log 2>&1
  [ $try = 3 ] && { echo "!! setup failed" >> $D/$SES.log; for x in "$@"; do echo "!! ${x#*:} failed at setup" >> $D/${x#*:}-colab.log; done; exit 1; }
  # Patch 2026-12-11: Colab answers 503 when flooded (H100 and L4 refused for 20 min while a G4 came at once), and many users report
  # an automatic block after too many retries: wait long between tries (COLAB_RETRY_WAIT seconds, default 15 min)
  timeout ${COLAB_RETRY_WAIT:-900} tail -f /dev/null
done
printf 'setup\t-\t%s\t%s\n' $t0 $(date +%s) >> $T
# Keepalive: Colab reclaims a runtime left with no SSH connection for about half an hour. VACE, match and r1data run off the runtime
# for an hour or more, the ssh master closes 30 min after its last use (ControlPersist), and on 2026-12-10 both runtimes were gone
# when bound reconnected (big2 and big, at 503's and 501's bound). One trivial command every 5 min keeps a connection open.
( while sleep 300; do ssh -o BatchMode=yes $first true < /dev/null > /dev/null 2>&1; done ) & KA=$!
one() {
  local host=${1%%:*} id=${1#*:}; local L=$D/$id-colab.log
  local ch=npc-$id rid=$id; case $id in creature-*) ch=$id; rid=c${id#creature-};; esac   # creature-NNN runs as cNNN
  python3 - "$C/$ch/00-brief/npc.json" "$host" <<'PY'
import json, sys; p, h = sys.argv[1:]; c = json.load(open(p)); c['gpu_host'] = h; open(p, 'w').write(json.dumps(c, indent=1) + '\n')
PY
  ( set -e
    GPU=$host CHAR=$ch workers/py/gsplat_suite/bake/bake.sh $C/$ch/work $rid-A tools >> $L 2>&1 || exit 1   # a fresh runtime has no tools until r1 stages them
    local steps=${STEPS:-r1 bound graft walk}; [ -s $D/$id.steps ] && steps=$(cat $D/$id.steps)   # ID.steps overrides STEPS for one character (a rerun from bound)
    for st in $steps; do
      a=$(date +%s); echo "== $id $st on $host $(date +%T)" >> $L
      case $st in   # bake[:STAGE]: the whole bake to r1 here, from STAGE (default frames); only VACE goes to the lab's ComfyUI
        bake*) r=${st#bake}; r=${r#:}; $S bake $ch --to ${BAKE_TO:-r1} ${r:+--resume $r} >> $L 2>&1 || exit 1 ;;   # BAKE_TO=r1data: no free r1 fit (a walker with no graft; 2026-12-09)
        *) $S $st $ch >> $L 2>&1 || exit 1 ;;
      esac
      printf '%s\t%s\t%s\t%s\n' $id $st $a $(date +%s) >> $T
    done
    echo "== $id done $(date +%T)" >> $L ) || echo "!! $id failed at $(grep '^== ' $L | tail -1)" >> $L
}
# SERIAL=1 runs them in turn on any session: a "big" session that Colab could only give an L4 (24 GB; three bakes side by side
# there risk the GPU memory) - 2026-12-10, when H100, G4 and A100 were all "Service Unavailable"
if [ -n "${SERIAL:-}" ] || [ "${SES#bake}" != "$SES" ]; then for x in "$@"; do one $x; done
else pids=(); for x in "$@"; do one $x & pids+=($!); sleep 60; done; wait "${pids[@]}"; fi   # not a bare wait: the keepalive never ends
kill $KA 2>/dev/null
/home/agent/.local/bin/colab stop -s $SES >> $D/$SES.log 2>&1
ssh -O exit $first >> $D/$SES.log 2>&1   # the multiplexed master outlives the runtime (ControlPersist): the next lane would ride it onto a terminated VM
printf 'stopped\t-\t%s\t%s\n' $t0 $(date +%s) >> $T
for x in "$@"; do id=${x#*:}; ch=npc-$id; case $id in creature-*) ch=$id;; esac; python3 - "$C/$ch/00-brief/npc.json" <<'PY'
import json, sys; p = sys.argv[1]; c = json.load(open(p)); c['gpu_host'] = 'gpu-lab'; open(p, 'w').write(json.dumps(c, indent=1) + '\n')
PY
done
/home/agent/.local/bin/colab usage >> $D/$SES.log 2>&1
echo "== lane $SES done $(date +%T)" >> $D/$SES.log
