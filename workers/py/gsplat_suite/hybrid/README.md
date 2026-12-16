# Hybrid splat figures (experiment, rusty-engine #11211 visual round)

A skinned base mesh under a bound splat character, so the mesh carries shape, silhouette and shadow casting while the
splats keep the detail. Measured on villager 452-B and enemy npc-470, 2026-11-28. Evidence:
`rusty-dagger/local/evidence/11211-visual/` (clips) and `local/review-sheets/11211-visual-*.png`.

Run with the Open3D python, `.runtime/tools/splat-mesh/bin/python`. ID is a dagger character with
`09-game/bound/final/{ID.glb,scaffold.glb}`.

```sh
F=/home/agent/dev/rusty-dagger/local/art/generated/people/dagger-characters/ID/09-game/bound/final
# recommended (round 2): the scaffold's own triangles, wrapped 6 mm under the splats, no remesh
python base_mesh.py $F/ID.glb $F/scaffold.glb OUT --source direct --tris 0 --beneath 0.006 \
    --wrap-clamp 0.010 --wrap-smooth 6 --wrap-rounds 5 --safety-rounds 0
# denser: raw Meshy (02-guide/wip/mesh-clay/model.glb) aligned by scaled ICP, then --dense ALIGNED.glb --tex 2048
python align_dense.py MESHY.glb $F/scaffold.glb ALIGNED.glb --tris 120000
python ambient_occlusion.py OUT                                # per-vertex and per-texel AO (occlusion.png)
python write_hybrid.py $F/ID.glb OUT ID-hyb.glb --detail-normals 1.0 --under-colour 0.025 --roughness 0.95
python splat_material.py ID-hyb.glb OUT ID-hyb-mat.glb [--metal steel]
```

- **Round 2 (Patch, 2026-11-28):** round 1's voxel remesh (6 mm, blur, open, fill) welded the face into the hood, which is
  what darkened and blotched faces. `--source direct` keeps the scaffold's own 46k triangles (face apart from the hood,
  armour plates whole); 120k raw Meshy looks the same in the hybrid. Stepping nose pokes back along the normal made noses worse (tried, dropped).
- `base_mesh.py` (default `--source scaffold`, round 1): the scaffold's solid, carved where 15% of 96 views see it in front of the splats, Surface Nets,
  16k triangles, then wrapped along its normals to `--beneath` behind the depth where the splats turn opaque
  (views that disagree by more than 4 cm are ignored, so an arm over the torso doesn't pull the torso out). Weights from
  the 8 nearest opaque Gaussians (hands and skirt joints included). `--source poisson` (Poisson through the Gaussians)
  left holes on both figures. The safety pass that keeps every vertex behind the opaque surface is over-eager: it shrinks
  half the mesh and halves texture coverage; v1 without it looked better.
- `write_hybrid.py`: the mesh as a `splatBaseMesh` primitive on the splats' skin, double-sided (the wrap crumples thin
  armour and single-sided faces then show as holes). `--under-colour M` colours it by vertex from the Gaussians within M
  metres instead of the baked texture, which left pale blotches where the splats are thin. `--detail-normals` tilts each
  Gaussian's `_NORMAL` by the slope of its height above the mesh, so folds take raking light.
- `splat_material.py`: per-Gaussian occlusion (rays at the base mesh), roughness by colour class (skin, leather, cloth)
  and `--metal steel` for low-saturation greys, packed in `_ALBEDO`'s alpha byte for the Engine experiment on
  rusty-engine branch `lead/hybrid-visual-11211` (`SplatAppearance.material`).

Render with that branch's `hybrid_review` example (lights: noon, golden, overcast, night, dungeon; named views; clips).

Round 3 (2026-11-28): the Engine branch's close curve (`--close BOOST,NEAR,FAR --close-bias M` in `hybrid_review`) lets the
splats draw over their own mesh near the camera; `--close 3,1.2,3.0 --close-bias 0.04` with `--fade 8,14` was the tried
curve. Skip `--detail-normals` on faces (it made a blotchy terminator). The far end is open: the scaffold's topology
defeats `xatlas` and Blender's Smart UV Project (thousands of few-texel charts), and `bake_texture.py` (composite bake, also
`--per-vertex` with `write_hybrid.py --vertex-colour`) samples neighbours where the scaffold skirt and the splat skirt
differ, so the mesh alone is speckled and loses fine patterns.

Round 4 (2026-11-28): the far end now textures from the paintings, not the splats. `base_mesh.py --keep-uv --no-bake` with
`--dense 02-guide/wip/rig-meshy/rigged-glb.glb` (Meshy's 41k remesh, already in the GLB bind frame, with its own atlas) wraps
that mesh and keeps its UVs; `project_paint.py BASE_DIR BAKE/r1-data 02-guide/scaffold/transform.json --tex 2048` then
projects the bake's 315 training paintings (orbit and VACE rings, `cameras.npz`, cut-out alpha and ignore masks) through the
scaffold's `after_icp` placement, with a ray test against the mesh for visibility. Use `--texture paint-raw` in
`write_hybrid.py`; `--match` (low-frequency gain toward the splats' `_ALBEDO`) looked the same in the fade and is optional.
The mesh alone keeps the hem zigzag and the face at 13-20 m, where the splat-sampled colours smeared them.

```sh
python base_mesh.py $F/ID.glb $F/scaffold.glb OUT --source direct --dense $C/02-guide/wip/rig-meshy/rigged-glb.glb --keep-uv \
    --no-bake --tris 0 --beneath 0.006 --wrap-clamp 0.010 --wrap-smooth 6 --wrap-rounds 5 --safety-rounds 0
python project_paint.py OUT BAKE/r1-data $C/02-guide/scaffold/transform.json --tex 2048
python ambient_occlusion.py OUT --tex 2048
python write_hybrid.py $F/ID.glb OUT ID-hyb.glb --texture paint-raw --roughness 0.95
python splat_material.py ID-hyb.glb OUT ID-hyb-mat.glb [--metal steel]
```

Splat polish round 1 (rusty-dagger #11211, 2026-11-28; Patch: visuals first, the splats' hands and detail far outshine the
mesh, take the best of both). The base mesh is now a **backdrop**: the splats draw at every distance (no fade), and the
mesh only fills what they leave open (see-through cloth, a thin hood from a high view) and casts the figure's shadow. In
the Engine: surface bias 3 cm, close bias 8 cm inside 1.2-3 m, diffuse wrap 0.6 (`SplatAppearance::diffuse_wrap`, which
ends the black half-faces under a side torch), material on, no splat shadow caster, no pixel grid (on a grid the mesh
shows between the blocks).

```sh
HOST=den-m5 build_hybrid.sh ID OUT [--metal steel] [--split-legs] [--weapon] [--tight] # base, occlusion, paint, trim, GLB; resumes; OUT/ID-hyb.glb
```

- `build_hybrid.sh` runs every step for one dagger character, on a Strix Halo when `HOST` is set (inputs synced to
  `~/.local/state/asset-cpu/work/splat-hybrid/ID`, Open3D venv `~/.local/state/asset-cpu/venv-o3d`). About 10-15 min a
  figure; four at a time per Halo. The scripts find `core_extract.py` through `SPLAT_SCAFFOLD_TOOLS`.
- `trim_base.py`: drops the mesh's hands (triangles mostly skinned to them; the splats draw hands), insets 4 mm, and drops
  what stands outside the splats' outline in 8 or more of 70 views. Pulling such vertices toward the splats folded 383-A's
  skirt in on itself, and deleting from fewer views took skirt panels: both showed the mesh's dark inside as a hole.
  Deleting mesh that pokes over thin splats (452-B's hood brim) opened npc-470's back plate; the close bias covers it.
- `--split-legs` (trim): drops the triangles that bridge the two legs and moves each leg's stray weights to its own side; a
  figure standing knees together (the Nymph, 010) otherwise draws one webbed leg.
- `--weapon` (trim `--keep-weapon 0.14`, write `--hide-weapon 0.14`): a weapon bound wholly to the right hand keeps its mesh
  beyond 14 cm of the hand and hides its splats there (alpha 0); the trim's hand cut otherwise took the blade, leaving 1,300-2,000
  small splats that read fuzzy. Only the right hand: the open left hand reaches 25-29 cm and would lose its fingers.
- `project_paint.py` writes `seen.png`; `write_hybrid.py --unseen-dark 1 --open 0.7 --unseen-floor 0.35` darkens texels
  no painting saw by the mesh's own occlusion, so a hood's or skirt's inside reads dark without going black.
- A character without Meshy's remesh (385; rusty-dagger #11392's own-rig creatures and static NPCs): `base_mesh.py --source
  direct` on the scaffold, `write_hybrid.py --under-colour 0.025` (vertex colour from the splats; the scaffold defeats
  unwrapping). `build_hybrid.sh` takes this route by itself when the remesh is missing, decimating the scaffold to 200k
  (`TRIS_SCAFFOLD`). An unlit figure (no `_ALBEDO`: the own-rig creatures draw their baked `_COLOR`) is coloured from
  `_COLOR`, and `splat_material.py` passes it through unchanged.
- A bake from painted views (`painted/painted_views.py`, data in `work/NNN/A/bake/pv-data`): `build_hybrid.sh` paints the
  base from those paintings at the transform's final placement (they were rendered there; the orbit data keeps `after_icp`),
  and `trim_base.py --paintings` also drops what stands outside the paintings' own outlines in 2 or more views. The
  splats' filled outline let a lump of the mesh through where the painter drew thin strands over it (454's hair by her neck).
- rusty-dagger's `authoring/tools/people/splat-hybrids.py OUT` puts each `ID-hyb.glb` in the art pack.


## Builds (where they are, and keeping them current)

- **Output:** `/data/splat-polish/hyb/ID-hyb.glb` (work in `ID/`, log `ID.run.log`). `batch.sh HOST N ID...` there runs N at a time
  and logs a line per figure to `batch-HOST.log`. Rusty-dagger's Puppet Studio runs one as an optional step after ship:
  `puppet splat run CH hybrid [-- --metal steel]` (on npc.json `cpu_host`, into `SPLAT_HYBRID_OUT`), and `puppet splat status`
  says **stale** when `ID-hyb.glb` is older than the shipped `09-game/bound/final/ID.glb`.
- **Who has one:** humanoid-route characters only (it needs Meshy's rigged remesh, `02-guide/wip/rig-meshy/rigged-glb.glb`): the
  39 villagers and enemies (2026-11-28) and the humanoid creatures (2026-12-02: 002, 007, 012, 016, 017, 019, 024-028, 031-033, 038
  from den-m5; 010, 015, 021, 029, 030, 035, 036 (`--metal steel`), 037 and npc-467 rebuilt on den-nimo after that day's refit
  and re-ship, all nine in `/data/splat-polish/hyb`; 015 without `--metal`, so its bones do not read as steel). On 2026-12-03
  (rusty-dagger #11370) 010 was rebuilt with `--split-legs`, 012 and 024 with `--metal steel --weapon` and 027 with `--weapon`,
  on den-nimo; their earlier builds are in `old-20261203/`. On 2026-12-04 (rusty-dagger #11392) the 26 creatures on their own
  rigs and the static NPCs npc-017 (folder 017), npc-023 and npc-024, none with a remesh, were built on den-m5 by the scaffold route: 004 first,
  then the rest; 005, 008, 009, 040 and 017 with `--tight`, their scaffolds standing well past their splats (the centaur's
  legs and mane). The game's creature hybrids are rusty-dagger Den #11347's (its worktree's
  `local/evidence/11347/hybrids`); it took the other 15 from den-m5 unchanged and wires these nine in with `splat-hybrids.py`.
- **Rebuild whenever the final changes** (a re-ship, a rebind, a refit): the steps resume from what exists, so clear the old work
  first, both `OUT/ID` and the Halo's `~/.local/state/asset-cpu/work/splat-hybrid/ID` (the sync to the Halo does not delete), or
  the old base mesh and paint are reused under the new splats. Old builds go to `old-YYYYMMDD/` beside them.
- **Creatures from Tripo or Hunyuan meshes:** the rigged remesh has no `TEXCOORD_0`, so `build_hybrid.sh` drops `--keep-uv`,
  decimates it to 200k triangles (`TRIS_NO_UV`) and `base_mesh.py` unwraps with xatlas. creature-015's 980k-triangle mesh never
  came out of the unwrap undecimated (13 h, twice); 190-420k took minutes. The Halos' `venv-o3d` needs `xatlas` (0.0.11; den-nimo's
  lacked it until 2026-12-02).
- **Into the game** is rusty-dagger's step (`authoring/tools/people/splat-hybrids.py`, then `scripts/data-sync.sh ship art`); the
  creatures are not in the art pack yet.
