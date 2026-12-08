#!/bin/bash
# gpu-stage.sh HOST WORK_DIR STAGE: run the staged bash lab-STAGE.sh in WORK_DIR on a GPU host (bake.sh's lab(), which stages
# the files and fetches the results, calls it). Where HOST's ComfyUI answers with the splat-stages node, the stage is a job in
# its queue (the "Splat bake stage script" node, after a prompt that unloads ComfyUI's models); this waits for it, prints its
# output as the ssh route did, and exits with the stage's exit code, or 3 / 4 / 5 when ComfyUI refused or failed the job /
# it was interrupted / it vanished (ComfyUI restarted mid-stage). Otherwise the stage runs over ssh, as before 2026-11-28.
#
# Env: VIA_COMFY=0 always ssh; VIA_COMFY=1 the queue or fail (exit 10). RunPod and Colab hosts (runpod*, colab*) have no
# ComfyUI and always use ssh. The GPU lab has its own route in bake.sh and is never passed here. COMFY_URL (default
# http://HOST-IP:8188), STAGE_TIMEOUT_MIN (0 = none), KEEP_MODELS=1 (skip the free-memory prompt).
set -u
H=$1; WD=$2; STAGE=$3; HERE=$(cd "$(dirname "$0")" && pwd)
direct() { exec ssh -o BatchMode=yes $H "export OMP_NUM_THREADS=8; cd $WD && nice -n 5 bash lab-$STAGE.sh"; }
case "${VIA_COMFY:-auto}:$H" in 0:*|*:runpod*|*:colab*) direct ;; esac
case $H in den-m5) IP=192.168.1.24 ;; den-nimo) IP=192.168.1.23 ;; *) IP=$(ssh -G $H 2>/dev/null | awk '/^hostname /{print $2}') ;; esac
URL=${COMFY_URL:-http://$IP:8188}
if ! curl -sf -m 10 $URL/object_info/SplatBakeStage 2>/dev/null | grep -q SplatBakeStage; then
  [ "${VIA_COMFY:-auto}" = 1 ] && { echo "gpu-stage: no splat-stages node at $URL (VIA_COMFY=1)" >&2; exit 10; }
  echo "gpu-stage: no splat-stages node at $URL; running $STAGE over ssh" >&2; direct
fi
python3 $HERE/splat_comfy_client.py --comfy $URL --work-dir $WD --timeout-minutes ${STAGE_TIMEOUT_MIN:-0} ${KEEP_MODELS:+--keep-models} stage $STAGE
rc=$?
# the stage's own output, from this run's header on (the node appends to comfy-STAGE.log), as the ssh route streamed it
ssh -o BatchMode=yes $H "awk '/^# splat-stages /{n=NR} {l[NR]=\$0} END{for(i=n+1;i<=NR;i++)print l[i]}' $WD/comfy-$STAGE.log" 2>/dev/null
exit $rc
