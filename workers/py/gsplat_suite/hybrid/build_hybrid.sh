#!/usr/bin/env bash
# build_hybrid.sh <CHAR_DIR|ID> [OUT_ROOT] [--out OUT_ROOT] [--host HOST] [--metal steel] [--split-legs] [--weapon] [--tight] [--match]
#
# One splat character's backdrop hybrid: its shipped splats over a base mesh that
# only fills what they leave open and casts the shadow. Writes OUT_ROOT/ID/ (base, paint, trim, logs) and OUT_ROOT/ID-hyb.glb.
#
#   base_mesh.py     Meshy's rigged remesh (02-guide/wip/rig-meshy/rigged-glb.glb) wrapped 6 mm under the splats, its UVs kept
#   ambient_occlusion.py, project_paint.py   painted from the bake's training paintings, unseen texels darkened by occlusion
#   trim_base.py     no hands, inset, nothing outside the splats' outline (or, for a bake from painted views, outside the
#                    paintings' own) or poking over what they show; --split-legs cuts
#                    the mesh between bare legs that touch at rest (creature-010); --weapon keeps a hand-bound weapon as
#                    painted mesh and hides its splats (write_hybrid.py --hide-weapon), crisper than its few Gaussians;
#                    --tight cuts what lies outside the outline from 4 views, not 8, within 8 mm, not 12: a scaffold that stands
#                    well past its splats (the centaur's legs and mane, rusty-dagger #11392) would show as bare mesh
#   write_hybrid.py, splat_material.py       the Engine GLB: splats, base mesh, per-Gaussian occlusion and roughness
#
# A character with no Meshy remesh (the creatures on their own rigs, the static NPCs): its scaffold, already
# in the final's bind frame, is the base mesh instead (decimated to TRIS_SCAFFOLD, 200k), coloured by vertex from the
# splats over it (write_hybrid.py --under-colour), so it needs neither the paintings nor their placement. Its weights come
# from the splats like every base mesh's, so it moves on the creature's own joints (a spear, a jaw, a flail chain).
#
# HOST=den-m5 (or --host den-m5) runs the steps on that Strix Halo: the inputs go to
# HOST:~/.local/state/asset-cpu/work/splat-hybrid/ID with these tools, and OUT_ROOT/ID comes back. The Halo's Open3D venv is
# ~/.local/state/asset-cpu/venv-o3d (python 3.12, open3d 0.20, as den-agents' splat-mesh runtime). Steps whose output exists
# are skipped, so a rerun resumes.
set -euo pipefail
if [ $# -lt 1 ] || [ "$1" = "-h" ] || [ "$1" = "--help" ]; then
    echo "usage: build_hybrid.sh <CHAR_DIR|ID> [OUT_ROOT] [--out OUT_ROOT] [--host HOST] [--metal steel] [--split-legs] [--weapon] [--tight] [--match]"
    exit 0
fi
TARGET=$1; shift
OUT=""
if [ $# -gt 0 ] && [[ "$1" != -* ]]; then
    OUT=$(realpath -m "$1"); shift
fi
METAL=(); TRIM=; WRITE=; MATCH=0
while [ $# -gt 0 ]; do
    case $1 in
        --out) OUT=$(realpath -m "$2"); shift 2 ;;
        --host|--gpu) HOST=$2; shift 2 ;;
        --metal) METAL=(--metal "$2"); shift 2 ;;
        --split-legs) TRIM="$TRIM --split-legs"; shift ;;
        --weapon) TRIM="$TRIM --keep-weapon 0.14"; WRITE="--hide-weapon 0.14"; shift ;;
        --tight) TRIM="$TRIM --outside-views 4 --margin 2"; shift ;;
        --match) MATCH=1; shift ;;
        *) echo "build_hybrid.sh: unknown option $1" >&2; exit 2 ;;
    esac
done
HERE=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
STUDIO_ROOT=${ASSET_STUDIO_ROOT:-$(cd "$HERE/../../../.." && pwd)}
SCAFFOLD_TOOLS=${SPLAT_SCAFFOLD_TOOLS:-$HERE/../scaffold}
OPEN3D_PY=${OPEN3D_PY:-$STUDIO_ROOT/.runtime/tools/splat-mesh/bin/python}
if [ -d "$TARGET" ]; then
    C=$(realpath "$TARGET")
    ID=$(basename "$C")
else
    ID=$TARGET
    CHAR_ROOT=${DAGGER_CHAR_ROOT:-$PWD}
    C=$(realpath -m "$CHAR_ROOT/$ID")
fi
F=$C/09-game/bound/final
if [ -z "$OUT" ]; then
    OUT=$C/09-game/bound/hybrid
fi
# The bake's training paintings: the character's own run (or optional ASSET_PIPELINE_ROOT live-evidence fallback). A bake from
# painted views (painted/painted_views.py) trained on bake/pv-data, which is there only when it did.
DATA=$(ls -d "$C"/work/*/A/bake/pv-data "$C"/work/*/A/bake/r1-data 2>/dev/null | head -1 || true)
if [ -z "$DATA" ] && [ -n "${ASSET_PIPELINE_ROOT:-}" ] && [ -f "$C/character.json" ]; then
    run=$(grep -o 'live-evidence/[^"]*/bake' "$C/character.json" | sort | uniq -c | sort -rn | head -1 | awk '{print $2}') || true
    if [ -n "$run" ]; then
        DATA=$ASSET_PIPELINE_ROOT/$run/r1-data
    fi
fi
# painted views were rendered from the scaffold at the transform's own placement; an orbit's paintings are projected at its after_icp one
PLACE=after_icp; [ "$(basename "${DATA:-none}")" != pv-data ] || PLACE=final
MESHY=$C/02-guide/wip/rig-meshy/rigged-glb.glb
ROUTE=remesh; NEEDS=("$F/$ID.glb" "$F/scaffold.glb" "$MESHY" "$C/02-guide/scaffold/transform.json" "$DATA/cameras.npz")
if [ ! -e "$MESHY" ] || [ -z "$DATA" ] || [ ! -e "$DATA/cameras.npz" ]; then
    ROUTE=scaffold; NEEDS=("$F/$ID.glb" "$F/scaffold.glb")
fi
for need in "${NEEDS[@]}"; do
    [ -e "$need" ] || { echo "$ID: missing $need" >&2; exit 2; }
done
mkdir -p "$OUT/$ID"
# A remesh rigged from an untextured mesh (the Tripo and Hunyuan creatures) has no TEXCOORD_0: xatlas unwraps it instead, after
# decimating it to at most TRIS triangles: creature-015's 980k-triangle mesh never came out of base_mesh.py (13 h, twice), while
# 190-420k ones took minutes (2026-12-02).
KEEP_UV=--keep-uv; TRIS=0
if [ $ROUTE = scaffold ]; then KEEP_UV=; TRIS=${TRIS_SCAFFOLD:-200000}; else python3 -c 'import json,struct,sys; d=open(sys.argv[1],"rb").read(); g=json.loads(d[20:20+struct.unpack_from("<I",d,12)[0]]); sys.exit(0 if "TEXCOORD_0" in g["meshes"][0]["primitives"][0]["attributes"] else 1)' "$MESHY" || { KEEP_UV=; TRIS=${TRIS_NO_UV:-200000}; }; fi

steps() {   # IN W TOOLS SCAFFOLD_TOOLS PY ...: the steps, wherever they run; IN holds glb, scaffold and (remesh) meshy, transform, data/
    local IN=$1 W=$2 T=$3; export SPLAT_SCAFFOLD_TOOLS=$4; local PY=$5 KEEP_UV=$6 TRIS=$7 TRIM=$8 WRITE=$9 ROUTE=${10} PLACE=${11} MATCH=${12}; shift 12
    local DENSE="--dense $IN/meshy" COLOUR="--texture paint-raw" MATCH_ARGS="" PAINT_DONE="$W/base/paint-raw.png"
    if [ "$MATCH" = 1 ]; then
        COLOUR="--texture paint"
        MATCH_ARGS="--match $IN/glb"
        PAINT_DONE="$W/base/.paint-matched"
    fi
    [ $ROUTE = remesh ] || { DENSE=; COLOUR="--under-colour 0.025"; }
    cd "$T"
    [ -f "$W/base/base.npz" ] || $PY base_mesh.py "$IN/glb" "$IN/scaffold" "$W/base" --source direct $DENSE $KEEP_UV \
        --no-bake --tris $TRIS --beneath 0.006 --wrap-clamp 0.010 --wrap-smooth 6 --wrap-rounds 5 --safety-rounds 0 > "$W/base.log" 2>&1
    [ -f "$W/base/occlusion.png" ] || $PY ambient_occlusion.py "$W/base" --tex 2048 > "$W/ao.log" 2>&1
    if [ $ROUTE = remesh ] && [ ! -f "$PAINT_DONE" ]; then
        $PY project_paint.py "$W/base" "$IN/data" "$IN/transform" --tex 2048 --placement $PLACE $MATCH_ARGS > "$W/paint.log" 2>&1
        [ "$MATCH" != 1 ] || touch "$W/base/.paint-matched"
    fi
    [ $PLACE != final ] || TRIM="$TRIM --paintings $IN/data $IN/transform"   # painted views: their own outlines trim the mesh too
    [ -f "$W/trim/base.npz" ] || $PY trim_base.py "$IN/glb" "$W/base" "$W/trim" $TRIM > "$W/trim.log" 2>&1
    $PY write_hybrid.py "$IN/glb" "$W/trim" "$W/plain.glb" $COLOUR --roughness 0.95 $WRITE > "$W/write.log" 2>&1
    $PY splat_material.py "$W/plain.glb" "$W/trim" "$W/hyb.glb" "$@" > "$W/material.log" 2>&1
}

if [ -z "${HOST:-}" ]; then
    IN=$OUT/$ID/in; mkdir -p "$IN"
    ln -sfn "$F/$ID.glb" "$IN/glb"; ln -sfn "$F/scaffold.glb" "$IN/scaffold"
    if [ $ROUTE = remesh ]; then ln -sfn "$MESHY" "$IN/meshy"; fi
    if [ $ROUTE = remesh ] || [ $PLACE = final ]; then   # the paintings: a remesh's texture, and a painted bake's trim
        ln -sfn "$C/02-guide/scaffold/transform.json" "$IN/transform"; ln -sfn "$DATA" "$IN/data"
    fi
    steps "$IN" "$OUT/$ID" "$HERE" "$SCAFFOLD_TOOLS" "$OPEN3D_PY" "$KEEP_UV" "$TRIS" "$TRIM" "$WRITE" $ROUTE $PLACE $MATCH "${METAL[@]}"
else
    R=.local/state/asset-cpu/work/splat-hybrid
    ssh -o BatchMode=yes "$HOST" "mkdir -p $R/tools/hybrid $R/tools/scaffold $R/$ID/in $R/$ID/w"
    rsync -a --exclude __pycache__ "$HERE/" "$HOST:$R/tools/hybrid/"
    rsync -a "$SCAFFOLD_TOOLS/core_extract.py" "$SCAFFOLD_TOOLS/arm_split.py" "$HOST:$R/tools/scaffold/"   # arm_split: base_mesh.py's weights (#11531)
    rsync -aL "$F/$ID.glb" "$HOST:$R/$ID/in/glb"; rsync -aL "$F/scaffold.glb" "$HOST:$R/$ID/in/scaffold"
    if [ $ROUTE = remesh ]; then rsync -aL "$MESHY" "$HOST:$R/$ID/in/meshy"; fi
    if [ $ROUTE = remesh ] || [ $PLACE = final ]; then
        rsync -aL "$C/02-guide/scaffold/transform.json" "$HOST:$R/$ID/in/transform"
        rsync -aL --delete --exclude '*.mp4' "$DATA/" "$HOST:$R/$ID/in/data/"
    fi
    rsync -a "$OUT/$ID/" "$HOST:$R/$ID/w/" --exclude in   # resume from whatever came back before
    ssh -o BatchMode=yes "$HOST" "cd ~/$R && OMP_NUM_THREADS=\${OMP_NUM_THREADS:-6} nice -n 10 bash -c $(printf '%q' "$(declare -f steps); steps ~/$R/$ID/in ~/$R/$ID/w ~/$R/tools/hybrid ~/$R/tools/scaffold ~/.local/state/asset-cpu/venv-o3d/bin/python '$KEEP_UV' '$TRIS' '$TRIM' '$WRITE' $ROUTE $PLACE $MATCH ${METAL[*]}")"
    rsync -a "$HOST:$R/$ID/w/" "$OUT/$ID/"
fi
cp "$OUT/$ID/hyb.glb" "$OUT/$ID-hyb.glb"
echo "$ID: $(tail -1 "$OUT/$ID/trim.log"); $(tail -1 "$OUT/$ID/material.log")"
