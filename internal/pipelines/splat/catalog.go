package splat

import "sort"

// ToolKind separates green-path pipeline steps from optional refinements, checks, and repair scripts.
type ToolKind string

const (
	KindNormal   ToolKind = "normal"
	KindOptional ToolKind = "optional"
	KindCheck    ToolKind = "check"
	KindFix      ToolKind = "fix"
)

// ToolSpec documents one splat pipeline step, check, or repair tool.
// Every script path resolves strictly inside asset-studio (`native:...` or `workers/py/...`) with zero sibling-repo coupling.
type ToolSpec struct {
	ID          string   `json:"id"`
	Order       int      `json:"order"`
	Kind        ToolKind `json:"kind"`
	Label       string   `json:"label"`
	AppliesTo   string   `json:"applies_to"` // all | humanoid | walker | static | creature
	Host        string   `json:"host"`       // local | gpu-lab | halo | halo|runpod|colab
	StageMap    string   `json:"stage_map"`  // canonical Lineage stage ID
	Script      string   `json:"script"`
	Summary     string   `json:"summary"`
	WhenToUse   string   `json:"when_to_use,omitempty"`
	ExampleArgs string   `json:"example_args,omitempty"`
	Tools       []string `json:"tools,omitempty"`
}

// Catalog returns the complete ordered registry of normal splat steps, creature steps,
// optional refinements, diagnostic checks, and the 15 repair/fix tools.
func Catalog() []ToolSpec {
	return []ToolSpec{
		// --- Tier 1: Normal Humanoid Green-Path Steps ---
		{
			ID: "init", Order: 1, Kind: KindNormal, Label: "Init Brief & Concepts",
			AppliesTo: "all", Host: "local", StageMap: "concept",
			Script:      "native:splat-init",
			Summary:     "Create character stage folders and seed 00-brief/npc.json & prompts.",
			ExampleArgs: "--walker",
		},
		{
			ID: "keys", Order: 2, Kind: KindNormal, Label: "Cutouts & Keyframes",
			AppliesTo: "all", Host: "local", StageMap: "reference",
			Script:      "native:imgops-cutout",
			Summary:     "Cut concept paintings from background via native Go flood cutout and prepare 1920px keyframes.",
			ExampleArgs: "[--tolerance 9]",
		},
		{
			ID: "clay", Order: 3, Kind: KindNormal, Label: "Clay Turnaround Views",
			AppliesTo: "all", Host: "gpu-lab", StageMap: "reference",
			Script:      "native:comfy-clay",
			Summary:     "Edit keyframes into matte-grey clay reference views via native Go ComfyUI client.",
			ExampleArgs: "[--host gpu-lab:8188]",
		},
		{
			ID: "mesh", Order: 4, Kind: KindNormal, Label: "Clay Proxy Mesh",
			AppliesTo: "all", Host: "local", StageMap: "proxy-mesh",
			Script:      "native:meshy-multiview",
			Summary:     "Reconstruct untextured 3D clay mesh (02-guide/wip/mesh-clay/model.glb) via native Go Meshy/Tripo client.",
			ExampleArgs: "[--mesher meshy|tripo]",
		},
		{
			ID: "rig", Order: 5, Kind: KindNormal, Label: "Scaffold Rig",
			AppliesTo: "humanoid", Host: "local", StageMap: "rig",
			Script:      "workers/py/gsplat/fit_rig.py",
			Summary:     "Fit humanoid skeleton and skinning weights into 02-guide/scaffold/scaffold.glb.",
			ExampleArgs: "[--rigger meshy|fit]",
		},
		{
			ID: "mannequin", Order: 6, Kind: KindNormal, Label: "3D Mannequin & Framing",
			AppliesTo: "humanoid", Host: "local", StageMap: "mannequin",
			Script:      "native:parahuman-mannequin",
			Summary:     "Build editable orbit/guide/mannequin.json via the warm Node compute worker.",
			ExampleArgs: "[--preset mpfb-wayfarer]",
		},
		{
			ID: "guide", Order: 7, Kind: KindNormal, Label: "Orbit Guide Videos",
			AppliesTo: "all", Host: "local", StageMap: "orbit-guide",
			Script:      "workers/py/blender/render_orbit.py",
			Summary:     "Render calibrated shaded & depth orbit guides from mannequin or clay proxy mesh.",
			ExampleArgs: "[--size 1920]",
		},
		{
			ID: "clip", Order: 8, Kind: KindNormal, Label: "H3 REF2VA Orbit Clip",
			AppliesTo: "all", Host: "gpu-lab", StageMap: "orbit-bank",
			Script:      "native:comfy-orbit-clip",
			Summary:     "Generate multi-view turnaround clip via ComfyUI and pack review video.",
			ExampleArgs: "[--size 1920]",
		},
		{
			ID: "bake", Order: 9, Kind: KindNormal, Label: "Orbit Cutouts, Cams & r1 Data",
			AppliesTo: "all", Host: "halo|runpod|colab", StageMap: "splat-prep",
			Script:      "workers/py/gsplat/loop_dataset.py",
			Summary:     "Prepare cutouts, Solv3R camera solve, and r1-data views.json for 3DGS training.",
			ExampleArgs: "--gpu den-nimo|den-m5",
		},
		{
			ID: "bound", Order: 10, Kind: KindNormal, Label: "Bound 3DGS Bake & Distil",
			AppliesTo: "humanoid", Host: "halo|runpod|colab", StageMap: "splat-bake",
			Script:      "workers/py/gsplat/train_loop_splat.py",
			Summary:     "Train bound 3DGS splat, distil runtime sizes (16k/32k), and clean strays.",
			ExampleArgs: "--sizes 16000|32000",
		},
		{
			ID: "walk", Order: 11, Kind: KindNormal, Label: "Walker Clips, Skirt & Tidy",
			AppliesTo: "walker", Host: "halo|runpod|colab", StageMap: "splat-export",
			Script:      "workers/py/gsplat/export_bound.py",
			Summary:     "Apply skirt/cloth bones, retarget walk clips, and drop loose strays.",
			ExampleArgs: "--sizes 16000",
		},
		{
			ID: "preview", Order: 11, Kind: KindNormal, Label: "Static Idle & Look Preview",
			AppliesTo: "static", Host: "halo|runpod|colab", StageMap: "splat-export",
			Script:      "workers/py/gsplat/export_bound.py",
			Summary:     "Render procedural idle & look preview clips for a static NPC.",
			ExampleArgs: "--sizes 32000",
		},
		{
			ID: "publish", Order: 12, Kind: KindNormal, Label: "Publish Playable Bundle",
			AppliesTo: "humanoid", Host: "local", StageMap: "splat-export",
			Script:  "workers/py/gsplat/export_bound.py",
			Summary: "Assemble playable .vsplat/.spz bundle and publish proofs to Asset Workbench Feed.",
		},
		{
			ID: "ship", Order: 13, Kind: KindNormal, Label: "Ship Engine GLB",
			AppliesTo: "all", Host: "local", StageMap: "splat-export",
			Script:      "workers/py/gsplat/bound_to_glb.py",
			Summary:     "Promote approved runtime size to 09-game/bound/final and emit Engine GLB.",
			ExampleArgs: "--size 16k-graft-tidy",
		},

		// --- Non-Humanoid Creature Route ---
		{
			ID: "creature-rig", Order: 51, Kind: KindNormal, Label: "Creature Rig",
			AppliesTo: "creature", Host: "local", StageMap: "rig",
			Script:      "workers/py/gsplat/hand_rig.py",
			Tools:       []string{"workers/py/gsplat/hand_rig.py", "workers/py/gsplat/flyer_rig.py"},
			Summary:     "Build custom creature skeleton (joint chains or wing-beat flyer rig).",
			ExampleArgs: "hand_rig.py MESH JOINTS.json OUT.glb",
		},
		{
			ID: "creature-motion", Order: 52, Kind: KindNormal, Label: "Creature Motion",
			AppliesTo: "creature", Host: "local", StageMap: "rig",
			Script:      "workers/py/gsplat/retarget_rest.py",
			Tools:       []string{"workers/py/gsplat/retarget_rest.py", "workers/py/gsplat/spider_gait.py", "workers/py/gsplat/chain_wave.py", "workers/py/gsplat/flyer_rig.py"},
			Summary:     "Generate walking/locomotion clip for creature skeleton.",
			ExampleArgs: "retarget_rest.py RIG SOURCE.glb OUT",
		},
		{
			ID: "creature-bind", Order: 53, Kind: KindNormal, Label: "Fit & Bind Round 1",
			AppliesTo: "creature", Host: "local", StageMap: "splat-bake",
			Script:      "workers/py/gsplat/upright_fit.py",
			Tools:       []string{"workers/py/gsplat/hull_filter.py", "workers/py/gsplat/upright_fit.py", "workers/py/gsplat/export_bound.py", "workers/py/gsplat/clip_check.py"},
			Summary:     "Filter hull, align round-1 splat onto creature rig, and bind weights.",
			ExampleArgs: "upright_fit.py RIG FIT_DATA SPLAT OUT --yaw 0",
		},
		{
			ID: "creature-playable", Order: 54, Kind: KindNormal, Label: "Creature Playable & Publish",
			AppliesTo: "creature", Host: "local", StageMap: "splat-export",
			Script:      "workers/py/gsplat/creature_playable.py",
			Summary:     "Pack full creature bake as .vsplat + scaled rig + playable character.json.",
			ExampleArgs: "SPLAT BINDING RIG TRANSFORM OUT --height 1.2",
		},

		// --- Optional Refinements ---
		{
			ID: "r1", Order: 101, Kind: KindOptional, Label: "Free Round-1 Fit",
			AppliesTo: "all", Host: "halo|runpod|colab", StageMap: "splat-bake",
			Script:    "workers/py/gsplat/train_loop_splat.py",
			Summary:   "Train unconstrained round-1 splat fit (sharp donor for face/hand grafting, or creature body).",
			WhenToUse: "After bake when grafting face/hands, or always for non-humanoid creatures.",
		},
		{
			ID: "graft", Order: 102, Kind: KindOptional, Label: "Graft Free Face & Hands",
			AppliesTo: "humanoid", Host: "local", StageMap: "splat-bake",
			Script:    "workers/py/gsplat/graft_free.py",
			Summary:   "Graft sharp free round-1 Gaussians onto face/hands of each runtime size.",
			WhenToUse: "Use when clay proxy has mitten hands or thick hood that blurred in bound bake.",
		},
		{
			ID: "hands", Order: 103, Kind: KindOptional, Label: "Re-Rest Open Hands",
			AppliesTo: "walker", Host: "local", StageMap: "splat-bake",
			Script:    "workers/py/gsplat/turn_hands.py",
			Summary:   "Rotate palm-forward open hands along forearm axis before walk clips.",
			WhenToUse: "Walkers with open palm-forward hands after graft and before walk.",
		},
		{
			ID: "csize", Order: 104, Kind: KindOptional, Label: "Distil Creature Runtime Size",
			AppliesTo: "creature", Host: "halo|runpod|colab", StageMap: "splat-export",
			Script:    "workers/py/gsplat/creature_size.py",
			Summary:   "Distil a 400k creature bake into a 32k runtime .vsplat + Engine GLB.",
			WhenToUse: "Reduce runtime creature size from ~20 MB to ~1.7 MB.",
		},
		{
			ID: "hybrid", Order: 105, Kind: KindOptional, Label: "Hybrid Base Mesh (Legacy)",
			AppliesTo: "all", Host: "halo", StageMap: "splat-export",
			Script:      "workers/py/gsplat_suite/hybrid/build_hybrid.sh",
			Summary:     "Build skinned shadow-casting base mesh painted from training views (or scaffold) beneath shipped splats.",
			WhenToUse:   "After ship whenever the shipped GLB changes (legacy bound-splat route).",
			ExampleArgs: "--out /path/to/hybrids --gpu den-m5 -- --tight",
		},
		{
			ID: "meshy-hybrid", Order: 106, Kind: KindNormal, Label: "Meshy Selective Hybrid Pipeline (Canonical)",
			AppliesTo: "all", Host: "colab|local", StageMap: "splat-export",
			Script:      "workers/py/gsplat_suite/hybrid/meshy_hybrid_pipeline.py",
			Summary:     "Canonical Selective Hybrid pipeline: approved concept -> 4-view NB3 clay -> Meshy 50K scaffold -> 40-view L2 NB3 paint -> 2K body + 3K BBSplat accents -> canonical 125-bone Parahuman rig (or optional 24-bone Meshy rig) -> live animated WebGL2 bundle.",
			WhenToUse:   "Default production path for bespoke characters (humanoids, armored NPCs, and creatures).",
			ExampleArgs: "-- --project rusty-dagger --preset hair-and-hem --rig-mode parahuman --gpu T4",
		},
		{
			ID: "parahuman-rig", Order: 107, Kind: KindNormal, Label: "Parahuman 125-Bone Hybrid Rig (Canonical)",
			AppliesTo: "humanoid", Host: "local", StageMap: "rig",
			Script:      "workers/py/bbsplat/bbsplat_gsplat/parahuman_rig.py",
			Summary:     "Transfer Asset Studio's canonical 125-bone Parahuman skeleton (breast_l/r, h_glute_l/r, 30 articulated fingers, twist & corrective helpers, native mpfb-123 clips, automatic surgical armpit separation) onto a 2K Selective Hybrid body GLB + skinned .bbbin accent cards.",
			WhenToUse:   "Canonical humanoid rigging step after Selective Hybrid bake.",
			ExampleArgs: "-- --body-dir 05-colab/hybrid-body --accent-npz ... --donor-posed 06-parahuman-rig/parahuman_donor_styled.glb --donor-rest 06-parahuman-rig/parahuman_donor_rest.glb --clip-pack 06-parahuman-rig/parahuman_authored_clips.glb --out-dir 07-bundle",
		},
		{
			ID: "rig-hybrid", Order: 108, Kind: KindOptional, Label: "Rig & Animate Selective Hybrid (Meshy 24-Bone)",
			AppliesTo: "all", Host: "local", StageMap: "rig",
			Script:      "workers/py/bbsplat/bbsplat_gsplat/rig_hybrid.py",
			Summary:     "Transfer 24-bone Meshy skeleton, clean arm/skirt weights, and Idle/Walk/Run clips onto a 2K Selective Hybrid body GLB + skinned .bbbin accent cards.",
			WhenToUse:   "Optional fallback when keeping a Meshy 24-bone auto-rig instead of the 125-bone Parahuman skeleton.",
			ExampleArgs: "-- --body-dir 05-colab/hybrid-body --accent-npz ... --rig-glb 06-rig/rigged-glb.glb --out-dir 07-bundle",
		},

		// --- Diagnostic Checks ---
		{
			ID: "status", Order: 201, Kind: KindCheck, Label: "Pipeline Disk Status",
			AppliesTo: "all", Host: "local", StageMap: "concept",
			Script:  "native:splat-status",
			Summary: "Instant native Go check of all normal/optional stage outputs, mannequin gate, and npc.json config.",
		},
		{
			ID: "mannequin-gate", Order: 202, Kind: KindCheck, Label: "Mannequin Framing Gate",
			AppliesTo: "humanoid", Host: "local", StageMap: "mannequin",
			Script:  "native:mannequin-gate",
			Summary: "Verify mannequin framing gate, arm clearance, and symmetry.",
		},
		{
			ID: "bind-drift", Order: 203, Kind: KindCheck, Label: "Measure Bone Drift",
			AppliesTo: "walker", Host: "local", StageMap: "rig",
			Script:      "workers/py/gsplat/bind_check.py drift",
			Summary:     "Measure how far upper-chest or hip Gaussians drift against Spine2/Hips over the walking clip.",
			ExampleArgs: "<body_dir> <scaffold.glb> <transform.json> <walking.json> <out.png>",
		},
		{
			ID: "bind-stretch", Order: 204, Kind: KindCheck, Label: "Measure Seam Stretch",
			AppliesTo: "walker", Host: "local", StageMap: "rig",
			Script:      "workers/py/gsplat/bind_check.py stretch",
			Summary:     "Find >2x neighbour-distance stretching seams during locomotion.",
			ExampleArgs: "<body_dir> <scaffold.glb> <transform.json> <walking.json> <out.png>",
		},
		{
			ID: "seethrough", Order: 205, Kind: KindCheck, Label: "Face & Robe Seethrough Check",
			AppliesTo: "all", Host: "local", StageMap: "splat-bake",
			Script:      "workers/py/gsplat/face_seethrough.py",
			Summary:     "Detect see-through patches on face and robe before publishing.",
			ExampleArgs: "--box whole --yaw 0 --png <out.png>",
		},
		{
			ID: "clip-fit", Order: 206, Kind: KindCheck, Label: "Skinned-Splat GLB Clip Fit",
			AppliesTo: "all", Host: "local", StageMap: "splat-export",
			Script:      "workers/py/gsplat_suite/gsplat/splat_glb_clip_fit.py",
			Summary:     "Compute or check clip-fit JSON (retargeted clips against a skinned-splat GLB).",
			ExampleArgs: "<model.glb> <out-clip-fit.json> <name=clip.glb[:mode]...>",
		},

		// --- 15 Special-Handling Repair / Fix Tools ---
		{
			ID: "rigid-weapon", Order: 301, Kind: KindFix, Label: "Bind Wiggling Weapon Rigidly",
			AppliesTo: "walker", Host: "local", StageMap: "rig",
			Script:    "workers/py/gsplat/rigid_weapon.py",
			Summary:   "Bind every Gaussian of an axe, sword, or staff wholly to the hand bone.",
			WhenToUse: "Weapon bends or wiggles with forearm/thigh during walk.",
		},
		{
			ID: "blade-patch", Order: 302, Kind: KindFix, Label: "Patch Foreshortened Blade",
			AppliesTo: "walker", Host: "local", StageMap: "splat-bake",
			Script:    "workers/py/gsplat/blade_patch.py",
			Summary:   "Replace a foreshortened sword stub with a clean tiled steel blade bound to the hand.",
			WhenToUse: "Painted sword pointed toward camera and baked as a stub.",
		},
		{
			ID: "upper-refit", Order: 303, Kind: KindFix, Label: "Refit Neck, Head & Shoulders",
			AppliesTo: "walker", Host: "local", StageMap: "rig",
			Script:    "workers/py/gsplat/upper_refit.py",
			Summary:   "Move low Neck/Head/Shoulder joints while preserving world positions, then rebind upper body.",
			WhenToUse: "Head/Neck sits too low or shifts between chest and head.",
		},
		{
			ID: "chest-bones", Order: 304, Kind: KindFix, Label: "Add Chest Bones & Calm Clavicle",
			AppliesTo: "walker", Host: "local", StageMap: "rig",
			Script:    "workers/py/gsplat/chest_bones.py",
			Summary:   "Append chest bones under Spine2 and calm excessive clavicle pull off ribcage.",
			WhenToUse: "Upper chest shifts or twists noticeably during walking clip.",
		},
		{
			ID: "wrist-move", Order: 305, Kind: KindFix, Label: "Reposition Wrist & Elbow Joints",
			AppliesTo: "walker", Host: "local", StageMap: "rig",
			Script:    "workers/py/gsplat/wrist_move.py",
			Summary:   "Move Hand/ForeArm joints out of the palm back to the true wrist/elbow and rebind arms.",
			WhenToUse: "Wide-A spread hands caused fit_rig to place the wrist in the palm.",
		},
		{
			ID: "hip-blend", Order: 306, Kind: KindFix, Label: "Blend Hips Into Thighs",
			AppliesTo: "walker", Host: "local", StageMap: "rig",
			Script:    "workers/py/gsplat/hip_blend.py",
			Summary:   "Smoothly blend Hips weights down into each thigh to eliminate buttock/hip tearing.",
			WhenToUse: "bind-stretch reports >2x stretch at the glute/thigh crease.",
		},
		{
			ID: "panel-weights", Order: 307, Kind: KindFix, Label: "Share Front Tabard/Panel Weights",
			AppliesTo: "walker", Host: "local", StageMap: "rig",
			Script:    "workers/py/gsplat/panel_weights.py",
			Summary:   "Share a front cloth flap/tabard smoothly between both legs and Hips so it stretches instead of splitting.",
			WhenToUse: "Front panel between legs splits into broken bits during stride.",
		},
		{
			ID: "adopt-weights", Order: 308, Kind: KindFix, Label: "Reassign Stray Bone Bindings",
			AppliesTo: "walker", Host: "local", StageMap: "rig",
			Script:    "workers/py/gsplat/adopt_weights.py",
			Summary:   "Move stray skirt-bound cuffs, hand-grabbed thigh guards, or sliding pauldrons onto the proper bone.",
			WhenToUse: "Legs stick to cloak edge, hand grabs thigh armour, or pauldrons slide.",
		},
		{
			ID: "leg-gap", Order: 309, Kind: KindFix, Label: "Drop Between-Leg Ghost Splats",
			AppliesTo: "walker", Host: "local", StageMap: "splat-bake",
			Script:    "workers/py/gsplat/leg_gap.py",
			Summary:   "Drop see-through Gaussians bridging bare legs that touched at rest.",
			WhenToUse: "Bare-legged character shows webbed splats stretching between knees/thighs.",
		},
		{
			ID: "leg-trench", Order: 310, Kind: KindFix, Label: "Recolour Inner-Leg Dark Crease",
			AppliesTo: "walker", Host: "local", StageMap: "splat-bake",
			Script:    "workers/py/gsplat/leg_trench.py",
			Summary:   "Recolour the dark shadow crease where bare legs touched at rest to match surrounding skin.",
			WhenToUse: "Dark vertical shadow line shows on inner thighs/calves after walk.",
		},
		{
			ID: "joint-needles", Order: 311, Kind: KindFix, Label: "Trim Bent-Elbow Needles",
			AppliesTo: "walker", Host: "local", StageMap: "splat-bake",
			Script:    "workers/py/gsplat/joint_needles.py",
			Summary:   "Trim elongated needle Gaussians along straight arms that poke out of bent elbows.",
			WhenToUse: "Spike/needle splats protrude from elbows during walk on wide-A rigs.",
		},
		{
			ID: "hand-islands", Order: 312, Kind: KindFix, Label: "Detach Hand-Grabbed Belt/Bag Islands",
			AppliesTo: "walker", Host: "local", StageMap: "rig",
			Script:    "workers/py/gsplat/hand_islands.py",
			Summary:   "Reassign disconnected belt/pouch Gaussians accidentally bound to a hanging hand back to their neighbours.",
			WhenToUse: "A hip bag or belt strip swings away with the hand during walk.",
		},
		{
			ID: "eye-mask", Order: 313, Kind: KindFix, Label: "Eye Blink Mask Report & Apply",
			AppliesTo: "all", Host: "local", StageMap: "splat-export",
			Script:    "workers/py/gsplat/eye_mask.py",
			Summary:   "Generate eye detection report PNG or apply hand-picked eye coordinates to an Engine GLB.",
			WhenToUse: "Static NPC or walker needs blink-mask picks in eye_picks.json.",
		},
		{
			ID: "layer-clip", Order: 314, Kind: KindFix, Label: "Hold Weapon Arm in Clips",
			AppliesTo: "walker", Host: "local", StageMap: "splat-export",
			Script:    "workers/py/gsplat/layer_clip.py",
			Summary:   "Bake a rig-held weapon arm layer into walking/around/idle clip JSONs so held weapons stay natural.",
			WhenToUse: "Walk clip swings a held sword/staff across the chest.",
		},
		{
			ID: "garment-recolour", Order: 315, Kind: KindFix, Label: "Recolour One Garment",
			AppliesTo: "all", Host: "halo", StageMap: "splat-export",
			Script:    "workers/py/gsplat/garment_recolour.py",
			Summary:   "Label one garment per Gaussian and recolour it in OKLCH with no rebake.",
			WhenToUse: "Generate color variants of a cloak, blouse, or skirt without retraining.",
		},
	}
}

// ByID returns the ToolSpec for a step, check, or fix tool ID.
func ByID(id string) (ToolSpec, bool) {
	for _, t := range Catalog() {
		if t.ID == id {
			return t, true
		}
	}
	return ToolSpec{}, false
}

// FilterByKind returns all tools matching kind (or all tools if kind is empty).
func FilterByKind(kind ToolKind) []ToolSpec {
	all := Catalog()
	if kind == "" {
		return all
	}
	out := make([]ToolSpec, 0, len(all))
	for _, t := range all {
		if t.Kind == kind {
			out = append(out, t)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Order < out[j].Order })
	return out
}
