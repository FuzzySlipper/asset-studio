package splat

import "sort"

// ToolKind separates canonical green-path pipeline steps from optional refinements, checks, repair scripts, and retired legacy steps.
type ToolKind string

const (
	KindNormal   ToolKind = "normal"
	KindOptional ToolKind = "optional"
	KindCheck    ToolKind = "check"
	KindFix      ToolKind = "fix"
	KindLegacy   ToolKind = "legacy"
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

// Catalog returns the complete ordered registry of canonical green-path Selective Hybrid steps,
// non-humanoid creature steps, optional refinements, diagnostic checks, the 15 repair/fix tools,
// and retired legacy bound-3DGS steps (kept callable for historical workspaces).
func Catalog() []ToolSpec {
	return []ToolSpec{
		// --- Tier 1: Canonical Selective Hybrid Green Happy Path ---
		{
			ID: "meshy-hybrid", Order: 1, Kind: KindNormal, Label: "Selective Hybrid Pipeline (Green Path End-to-End)",
			AppliesTo: "all", Host: "colab|local", StageMap: "splat-export",
			Script:      "workers/py/gsplat_suite/hybrid/meshy_hybrid_pipeline.py",
			Summary:     "Canonical green happy path: approved concept -> 4-view NB3 clay -> Meshy 50K scaffold -> 44-view L2 NB3 paint (#30343b RGBA cutout + 2K face gate) -> Colab T4 2K PBR + 3K BBSplat accents -> Parahuman 125-bone rig (animated) or 5-bone Idle + blinks (static/props).",
			WhenToUse:   "Default production path for every bespoke character (animated humanoids & static/prop-bearing NPCs).",
			ExampleArgs: "-- --project rusty-dagger --preset hair-and-hem --rig-mode parahuman --gpu T4",
		},
		{
			ID: "clay", Order: 2, Kind: KindNormal, Label: "4-View Orthographic NB3 Clay",
			AppliesTo: "all", Host: "local|gpu-lab", StageMap: "splat-prep",
			Script:      "native:comfy-clay",
			Summary:     "Generate 4 orthographic matte light-grey clay views (front/back/left/right, <=6% height spread) locked to the approved concept (A-pose for animated; in-pose w/ props for static clutter).",
			ExampleArgs: "[--host gpu-lab:8188]",
		},
		{
			ID: "mesh", Order: 3, Kind: KindNormal, Label: "Meshy 50K 4-View Scaffold (+ Walk/Run)",
			AppliesTo: "all", Host: "local", StageMap: "splat-prep",
			Script:      "native:meshy-multiview",
			Summary:     "Reconstruct untextured 50K clay scaffold (03-meshy/model.glb -> 02-guide/scaffold/scaffold.glb) via Meshy 4-view; also export Meshy Walk/Run GLBs for animated humanoids.",
			ExampleArgs: "[--mesher meshy]",
		},
		{
			ID: "paint-views", Order: 4, Kind: KindNormal, Label: "44-View L2 NB3 Paint, RGBA Cutout & 2K Face Gate",
			AppliesTo: "all", Host: "local", StageMap: "splat-prep",
			Script:      "workers/py/gsplat_suite/painted/painted_views.py",
			Summary:     "Frame, render 44 clay cameras, 3D-project & paint 11 L2 grids, run border-seeded #30343b RGBA cutout against clay masks, split/stabilize (--no-face-tps if >18px), and verify local 2K Open3D face close-up before GPU.",
			ExampleArgs: "frame|render|check-scaffold|project|paint|split|data CHAR_DIR",
		},
		{
			ID: "hybrid-bake", Order: 5, Kind: KindNormal, Label: "Colab T4 Selective Hybrid Bake (2K Body + 3K BBSplat)",
			AppliesTo: "all", Host: "colab", StageMap: "splat-bake",
			Script:      "workers/py/gsplat_suite/hosts/colab/run_humanoid_trial.sh",
			Summary:     "Bake 2K PBR body (hair-and-hem) and train 3,072x16x16 direct BBSplat accents (5,000 steps on single Colab T4 with auto-stop credits guard; target halo_spill < 0.01).",
			ExampleArgs: "--subject npc-NNN --gpu T4 --accent-cap 3072 --hybrid-steps 5000 --hybrid-only",
		},
		{
			ID: "parahuman-rig", Order: 6, Kind: KindNormal, Label: "Parahuman 125-Bone Hybrid Rig (Animated Green Path)",
			AppliesTo: "humanoid", Host: "local", StageMap: "splat-export",
			Script:      "workers/py/bbsplat/bbsplat_gsplat/parahuman_rig.py",
			Summary:     "Transfer canonical 125-bone Parahuman skeleton (breast_l/r, h_glute_l/r, 30 fingers, surgical armpit separation, native mpfb-123 + Meshy-Walk/Run clips) onto 2K Selective Hybrid body + skinned 3K .bbbin cards.",
			WhenToUse:   "Canonical rigging step for all animated humanoids after Selective Hybrid bake.",
			ExampleArgs: "-- --body-dir 05-colab/hybrid-body --accent-npz ... --donor-posed 06-parahuman-rig/parahuman_donor_styled.glb --donor-rest 06-parahuman-rig/parahuman_donor_rest.glb --clip-pack 06-parahuman-rig/parahuman_authored_clips.glb --meshy-clip Meshy-Walk=... --out-dir 07-bundle",
		},
		{
			ID: "static-idle-rig", Order: 7, Kind: KindNormal, Label: "Static/Prop 5-Bone Idle + Blink Export (Clutter Green Path)",
			AppliesTo: "static", Host: "local", StageMap: "splat-export",
			Script:      "workers/py/bbsplat/bbsplat_gsplat/seated_rig.py",
			Summary:     "Bind in-pose seated/gown/prop-bearing Selective Hybrid character to a lightweight 5-bone Standing-Idle rig with 12s irregular procedural eye blinks for Studio Hub live review & 3D defect polish.",
			WhenToUse:   "Canonical export step for static, seated, floor-gown, or prop-bearing clutter NPCs sculpted in-pose.",
			ExampleArgs: "-- --body-dir 05-colab/hybrid-body --accent-npz ... --transform ... --stance standing --eye-centers xR,yR,zR;xL,yL,zL --out-dir 07-bundle",
		},
		{
			ID: "fix-defects", Order: 8, Kind: KindNormal, Label: "3D Defect Ticket Geodesic Repair (2s Local Polish)",
			AppliesTo: "all", Host: "local", StageMap: "splat-export",
			Script:      "workers/py/bbsplat/bbsplat_gsplat/repair_defects.py",
			Summary:     "Apply Hub 3D Mark Defect tickets (red-only geodesic harmonic inpainting or red+green color transfer, crossing UV seams without jumping air gaps) and patch _core.glb in ~2s with zero Colab re-bake.",
			WhenToUse:   "After Hub review whenever Mark Defect pins flag inner-limb smear, crease seams, or stray paint.",
			ExampleArgs: "-- --body-dir 05-colab/hybrid-body --batch rb-... --item npc-NNN.bbsplat.json --core-glb 07-bundle/npc-NNN_core.glb --resolve",
		},

		// --- Tier 2: Non-Humanoid Creature Route (Direct 6K BBSplat) ---
		{
			ID: "direct-bbsplat", Order: 50, Kind: KindNormal, Label: "Direct Budgeted BBSplat (6,144x16x16 Creatures)",
			AppliesTo: "creature", Host: "colab|halo", StageMap: "splat-bake",
			Script:      "workers/py/bbsplat/bbsplat_gsplat/train.py",
			Summary:     "Train 6,144x16x16 Direct Budgeted BBSplat directly on 40-view L2 dataset (7,000 steps) for non-humanoid creatures or unwelded legacy scaffolds.",
			ExampleArgs: "--cap-max 6144 --tex-size 16 --steps 7000 --quad-bound 1.0 --clamp-rgb --bbox-crop --bilagrid --robust-loss spotless",
		},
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

		// --- Tier 3: Optional Refinements & Fallbacks ---
		{
			ID: "rig-hybrid", Order: 101, Kind: KindOptional, Label: "Rig & Animate Selective Hybrid (Meshy 24-Bone Fallback)",
			AppliesTo: "all", Host: "local", StageMap: "rig",
			Script:      "workers/py/bbsplat/bbsplat_gsplat/rig_hybrid.py",
			Summary:     "Optional fallback: transfer 24-bone Meshy skeleton and Idle/Walk/Run clips onto a 2K Selective Hybrid body + skinned .bbbin cards instead of the canonical 125-bone Parahuman skeleton.",
			WhenToUse:   "Fallback only when keeping a Meshy 24-bone auto-rig instead of Parahuman 125-bone.",
			ExampleArgs: "-- --body-dir 05-colab/hybrid-body --accent-npz ... --rig-glb 06-rig/rigged-glb.glb --out-dir 07-bundle",
		},
		{
			ID: "r1", Order: 102, Kind: KindOptional, Label: "Free Round-1 Fit (Creature/Legacy)",
			AppliesTo: "all", Host: "halo|runpod|colab", StageMap: "splat-bake",
			Script:    "workers/py/gsplat/train_loop_splat.py",
			Summary:   "Train unconstrained round-1 splat fit (creature body or legacy face/hand donor).",
			WhenToUse: "Non-humanoid creature route or legacy bound-3DGS workspaces.",
		},
		{
			ID: "graft", Order: 103, Kind: KindOptional, Label: "Graft Free Face & Hands (Legacy)",
			AppliesTo: "humanoid", Host: "local", StageMap: "splat-bake",
			Script:    "workers/py/gsplat/graft_free.py",
			Summary:   "Graft sharp free round-1 Gaussians onto face/hands of a legacy bound-3DGS runtime size.",
			WhenToUse: "Legacy bound-3DGS route only (not needed in Selective Hybrid).",
		},
		{
			ID: "hands", Order: 104, Kind: KindOptional, Label: "Re-Rest Open Hands (Legacy)",
			AppliesTo: "walker", Host: "local", StageMap: "splat-bake",
			Script:    "workers/py/gsplat/turn_hands.py",
			Summary:   "Rotate palm-forward open hands along forearm axis before legacy walk clips.",
			WhenToUse: "Legacy bound-3DGS walkers only.",
		},
		{
			ID: "csize", Order: 105, Kind: KindOptional, Label: "Distil Creature Runtime Size",
			AppliesTo: "creature", Host: "halo|runpod|colab", StageMap: "splat-export",
			Script:    "workers/py/gsplat/creature_size.py",
			Summary:   "Distil a 400k creature bake into a 32k runtime .vsplat + Engine GLB.",
			WhenToUse: "Legacy creature route (prefer direct-bbsplat 6,144x16x16).",
		},
		{
			ID: "hybrid", Order: 106, Kind: KindOptional, Label: "Hybrid Base Mesh (Legacy)",
			AppliesTo: "all", Host: "halo", StageMap: "splat-export",
			Script:      "workers/py/gsplat_suite/hybrid/build_hybrid.sh",
			Summary:     "Build skinned shadow-casting base mesh beneath legacy shipped bound splats.",
			WhenToUse:   "Legacy bound-3DGS route only (superseded by meshy-hybrid).",
			ExampleArgs: "--out /path/to/hybrids --gpu den-m5 -- --tight",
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

		// --- Tier 6: Retired Legacy H3-Orbit / Bound-3DGS Steps (Superseded by Selective Hybrid Green Path) ---
		{
			ID: "init", Order: 401, Kind: KindLegacy, Label: "[Legacy] Init Brief & Concepts",
			AppliesTo: "all", Host: "local", StageMap: "concept",
			Script:      "native:splat-init",
			Summary:     "Legacy bound-3DGS workspace init (superseded by meshy-hybrid).",
			ExampleArgs: "--walker",
		},
		{
			ID: "keys", Order: 402, Kind: KindLegacy, Label: "[Legacy] Cutouts & Keyframes",
			AppliesTo: "all", Host: "local", StageMap: "reference",
			Script:      "native:imgops-cutout",
			Summary:     "Legacy 1920px keyframe cutout for H3 orbit clips (superseded by meshy-hybrid).",
			ExampleArgs: "[--tolerance 9]",
		},
		{
			ID: "rig", Order: 403, Kind: KindLegacy, Label: "[Legacy] Scaffold Rig (fit_rig)",
			AppliesTo: "humanoid", Host: "local", StageMap: "rig",
			Script:      "workers/py/gsplat/fit_rig.py",
			Summary:     "Legacy scaffold rig fit (superseded by parahuman-rig 125-bone transfer).",
			ExampleArgs: "[--rigger meshy|fit]",
		},
		{
			ID: "mannequin", Order: 404, Kind: KindLegacy, Label: "[Legacy] 3D Mannequin & Framing",
			AppliesTo: "humanoid", Host: "local", StageMap: "mannequin",
			Script:      "native:parahuman-mannequin",
			Summary:     "Legacy orbit-video mannequin guide (not used in meshy-hybrid).",
			ExampleArgs: "[--preset mpfb-wayfarer]",
		},
		{
			ID: "guide", Order: 405, Kind: KindLegacy, Label: "[Legacy] Orbit Guide Videos",
			AppliesTo: "all", Host: "local", StageMap: "orbit-guide",
			Script:      "workers/py/blender/render_orbit.py",
			Summary:     "Legacy Blender shaded/depth orbit guide videos for H3 REF2VA (superseded by painted_views.py 44-view exact cameras).",
			ExampleArgs: "[--size 1920]",
		},
		{
			ID: "clip", Order: 406, Kind: KindLegacy, Label: "[Legacy] H3 REF2VA Orbit Clip",
			AppliesTo: "all", Host: "gpu-lab", StageMap: "orbit-bank",
			Script:      "native:comfy-orbit-clip",
			Summary:     "Retired H3 REF2VA video orbit clip (superseded by 44-view L2 NB3 paint).",
			ExampleArgs: "[--size 1920]",
		},
		{
			ID: "bake", Order: 407, Kind: KindLegacy, Label: "[Legacy] Orbit Cutouts, Cams & r1 Data",
			AppliesTo: "all", Host: "halo|runpod|colab", StageMap: "splat-prep",
			Script:      "workers/py/gsplat/loop_dataset.py",
			Summary:     "Legacy Solv3R camera solve for H3 video orbits (superseded by painted_views.py).",
			ExampleArgs: "--gpu den-nimo|den-m5",
		},
		{
			ID: "bound", Order: 408, Kind: KindLegacy, Label: "[Legacy] Bound 3DGS Bake & Distil",
			AppliesTo: "humanoid", Host: "halo|runpod|colab", StageMap: "splat-bake",
			Script:      "workers/py/gsplat/train_loop_splat.py",
			Summary:     "Retired 400k bound 3DGS bake & 16k/32k distillation (superseded by Selective Hybrid 2K + 3K BBSplat).",
			ExampleArgs: "--sizes 16000|32000",
		},
		{
			ID: "walk", Order: 409, Kind: KindLegacy, Label: "[Legacy] Walker Clips, Skirt & Tidy",
			AppliesTo: "walker", Host: "halo|runpod|colab", StageMap: "splat-export",
			Script:      "workers/py/gsplat/export_bound.py",
			Summary:     "Legacy bound-3DGS walker export (superseded by parahuman-rig).",
			ExampleArgs: "--sizes 16000",
		},
		{
			ID: "preview", Order: 410, Kind: KindLegacy, Label: "[Legacy] Static Idle & Look Preview",
			AppliesTo: "static", Host: "halo|runpod|colab", StageMap: "splat-export",
			Script:      "workers/py/gsplat/export_bound.py",
			Summary:     "Legacy bound-3DGS static idle preview (superseded by static-idle-rig).",
			ExampleArgs: "--sizes 32000",
		},
		{
			ID: "publish", Order: 411, Kind: KindLegacy, Label: "[Legacy] Publish Playable Bundle",
			AppliesTo: "humanoid", Host: "local", StageMap: "splat-export",
			Script:  "workers/py/gsplat/export_bound.py",
			Summary: "Legacy bound-3DGS playable publish (superseded by Selective Hybrid .bbsplat.json Hub review).",
		},
		{
			ID: "ship", Order: 412, Kind: KindLegacy, Label: "[Legacy] Ship Bound-3DGS Engine GLB",
			AppliesTo: "all", Host: "local", StageMap: "splat-export",
			Script:      "workers/py/gsplat/bound_to_glb.py",
			Summary:     "Legacy bound-3DGS ship command.",
			ExampleArgs: "--size 16k-graft-tidy",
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
