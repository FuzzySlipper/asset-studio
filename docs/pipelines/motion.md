# Pipeline `motion`

## Playbook

- **Full First-Person (FPS) & Weapon Rig Authoring Guide (agent handoff):** [`docs/motion/fps-authoring.md`](../motion/fps-authoring.md)
- **Base range-limited control spec (`motion-spec/1`):** [`docs/motion/authoring-v1.md`](../motion/authoring-v1.md)

### Key FPS CLI Commands
```bash
studio motion weapon-init <weapon.glb> --recipe <axe|sword|rifle|longarm|pistol> -o <weapon.meta.json> [--flip-edge]
studio motion grip <weapon.glb> --weapon-rig <weapon.meta.json> --out-weapon-rig <weapon.rig.json> --proof grip.png --weapon-gizmos
studio motion init-fps --archetype <all|rifle|shotgun|pistol|melee> --out-dir <dir>
studio motion validate <spec.motion.json> --fps --fps-context <fps-context.json> --strict --json
studio motion preview <spec.motion.json> --fps-context <fps-context.json> --views 2h-proof --weapon-gizmos [--focus hand_l] [--video] --out <sheet.png|clip.mp4>
studio motion bake <spec.motion.json> --fps-context <fps-context.json> --rig <mpfb-57-fps|mixamo-22> --out <clip.glb>
```

## Dev Log

- 2026-12-21: FPS weapon motion: weaponIk layers gain opt-in curve:'flow' (velocity-continuous path, per-key speed + hitPause); fps_melee_slash, fps_throw and buildEdgeLeadingSwingKeys use it at 60 fps. Arm solver replaced with a bounded least-squares solve over all 9 arm controls plus whole-clip arm-pose selection (weapon-track.ts); held targets bake as one pose. mpfb bakes with --reference-rig/--character-glb now solve on that character's bone lengths; mixamo-22 solves keep the clavicle at rest because the retarget drops it, so reported reach errors rise to the true value. Measured: rusty-wandering spear idle hand drift 63 -> 0 mm; sabre slash miss 103 mm/21 deg -> 79 mm/18 deg and largest hand acceleration 622 -> 185 m/s2 (flow, 60 fps); tales-doom crowbar exported hand vs authored mean 134 -> 118 mm. rusty-wandering spear thrust still misses by ~170 mm/47 deg: the authored hold is outside the arm's joint limits.
- 2026-12-19: FPS authoring & 2H weapon-rig overhaul: mesh-scanned offHandGrip cradle/wrap, vertical rifle orientation, wide-rig Mixamo/Parabot postSolveTargetGlbOffHandLock bake, standardized weapon-rig/1 parts & movingParts/coupledParts, 3D WeaponRigGizmo (--weapon-gizmos + FPS Lab controls), edge-leading melee (leadWith: cuttingEdge + buildEdgeLeadingSwingKeys), live weaponIk/movingParts playback in Motion Studio, palm-center 2H wrap IK (0.1–1.7mm lock on felling axe chop), 2H off-hand slip diagnostics across validate/preview/FPS HUD, and agent handoff guide in docs/motion/fps-authoring.md.
- 2026-12-18: Paracritter B2 (#11907): added pluggable CreatureClipGenerator registry & creature-clip-spec/1 format with two backends: (1) strictly siloed procedural-animals (MIT port of threejs-procedural-animals c95ae49, 16 mammal species, exact inv(M_world[parent])*M_world[c] hierarchical glTF conversion, wolf walk 0.63% S slide / 0 mm pen, horse walk 0.49% S slide / 0 mm pen), and (2) declarative-gait across all 7 creature-v1 families (hipparion walk 1.20s / 1.60 m/s / 0.14% S slide / 0 mm pen matching rusty-wandering side-by-side). Fixed in-place treadmill world-space foot-slide measurement & radial-rig forward-axis detection in creature-audit & creature-retarget. Added studio motion creature-describe, creature-bake, and zero-server GLB/side-by-side support in studio motion preview.
- 2026-12-18: Paracritter B1 (#11906): replaced hardcoded humanoid rig ternaries in @asset-studio/motion with data-driven rig-profile registry (3 humanoid + 7 creature-v1 families loaded from @asset-studio/paracritter-data), added scale-normalized creature audit metrics (foot slide % S, joint + CPU-skinned surface ground penetration, dynamically-similar jitter/angular pops, posed triangle stretch/compression, stance-sweep direction, toe forward, high-flexion IK bend pole, proof-sheet hook), added chain-based creature retargeter with arc-length chain resampling + cyclic 2-bone contract leg IK foot re-planting + synthesized skins[0] on studio motion audit-glb/retarget. Measured on real Mesh2Motion CC0 clips: fox walk.glb -> quad-v1 (digitigrade, S=1.309m) foot slide 19.04% S -> 1.28% S (audit 1.28% S, 0mm pen, sweep=1.0, ik=pass); horse walk.glb -> quad-v1 (unguligrade, S=1.413m) foot slide 10.73% S -> 8.50% S retarget / 0.34% S audit (0mm pen, sweep=1.0, ik=pass); fox 2-spine/2-neck/4-tail -> 4-spine/3-neck/7-tail chain resampling passes audit with 1.28% S slide.
