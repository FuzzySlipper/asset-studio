# Parahuman Runtime Data Contract (`parahuman-data/1`)

This document locks the authoring-to-engine boundary between **Asset Studio** (authoring, AI texture/wig baking, cloth draping, validation) and **runtime engine consumers** (such as `FuzzySlipper/rusty-parahuman` for `rusty-engine`).

## Design Principles

1. **Asset Studio authors; the engine consumes read-only bundles.** Runtime games never depend on Node, Three.js, Python, Blender, or ComfyUI.
2. **One compact data bundle (`~13 MB` core packs + catalogs).** Synced cleanly via:
   ```bash
   ./bin/studio export-parahuman-data <target-dir> [--json]
   ```
3. **1 KB character DNA recipes (`parahuman/1`).** Save files and procedural NPC spawns serialize only sliders, layer IDs, wardrobe IDs, and palette tints—not megabytes of baked character meshes.
4. **Standard runtime animation & facial morph contract.** MPFB2's 123-bone authoring rig rolls up cleanly to the 22 standard `mixamorig:*` joints with 4 weights/vertex, and `body.skin` carries 8 canonical glTF 2.0 portrait blendshapes.

---

## Bundle Directory Layout

Exported by `studio export-parahuman-data <target-dir>`:

```text
<target-dir>/
├── manifest.json            # schema: "parahuman-data/1" + SHA-256 checksums for every file
├── bone-map.json            # schema: "parahuman-bone-map/1" (MPFB2-123 -> Mixamo-22 + 8 expressions)
├── packs/
│   ├── mesh.aspack          # MPFB2 medium body topology (13,380 skin verts / 15,794 render verts / 26,756 tris)
│   ├── proxy-low.aspack     # MPFB2 low-LOD crowd proxy (~3k tris, male & female variants)
│   ├── skeleton.aspack      # 121-bone rest hierarchy, 8-weight skinning, twist/helper solver rules
│   ├── targets-macro.aspack # Macro morph bank (gender, age, muscle, weight, height, proportions)
│   ├── targets-detail.aspack# Detail morph bank (face, head, torso, limbs, breast shapes)
│   └── skin-lines.aspack    # Optional procedural skin line overlay bank
├── faces/
│   ├── index.json           # schema: "parahuman-faces-index/1"
│   └── {eyes,brows,lips,nose,complexion,irises}/*.png
├── garments/
│   ├── index.json           # schema: "parahuman-garments-index/1"
│   └── {tunic,trousers,...}/*.png
└── wardrobe/
    ├── index.json           # schema: "parahuman-wardrobe-index/1"
    └── {boots,pauldrons,bracers,belt,helmet,hair}/*.{glb,json}
```

Authoring-only directories (`wardrobe/sources/`, `wardrobe/audits/`) are omitted by default unless `--include-sources` is passed.

---

## Binary `.aspack` v1 Container Format

Every `.aspack` file is a little-endian binary container:

| Offset | Size | Type | Meaning |
| --- | --- | --- | --- |
| `0` | 4 | ASCII | Magic `"ASPK"` (`0x41 0x53 0x50 0x4B`) |
| `4` | 1 | `u8` | Format version (`1`) |
| `5` | 3 | `u8[3]` | Reserved (`0`) |
| `8` | 4 | `u32 LE` | `header_len` (UTF-8 JSON header byte length) |
| `12` | 4 | `u32 LE` | `payload_len` (zlib-compressed payload byte length) |
| `16` | `header_len` | UTF-8 JSON | `{ schema: "aspack/1", rawBytes, meta, chunks: { name: { offset, length } } }` |
| `16 + header_len` | `payload_len` | zlib stream | Decompresses to `rawBytes` of tightly packed typed arrays (`f32`, `u16`, `i16`, `u8`) |

### Pack Chunks

- **`mesh.aspack`**: `base` (`f32[skinVerts*3]`), `uvMap` (`u16[renderVerts]`), `uv` (`f32[renderVerts*2]`), `tri` (`u16[triangles*3]`), `skinTri` (`u16[triangles*3]`), `regions` (`u8[skinVerts]`). `meta` holds `eyeL`, `eyeR`, and `landmarks`.
- **`proxy-low.aspack`**: Male (`male.*`) and female (`female.*`) low-LOD crowd meshes (`uvMap`, `uv`, `tri`, `skinTri`, `srcV`, `srcW`, `offset`, `regions`), bound to the morphed `mesh.aspack` surface via barycentric transfer (`srcV`/`srcW` + scaled `offset`).
- **`skeleton.aspack`**: `idx` (`u8[skinVerts*k]`), `w` (`u16[skinVerts*k]`, divided by `65535.0`), `points` (`f32`), plus `meta.bones` (121 rest bones with `name`, `parent`, `kind`, `world[16]`), `meta.breastL/R`, and `meta.rules`.
- **`targets-macro.aspack` / `targets-detail.aspack`**: Sparse quantized delta targets: `idx` (`u16[]` skin vertex indices), `d` (`i16[]` xyz deltas scaled by `meta.unit`, typically `1e-4` m), and `meta.targets` as `[[name, count], ...]` sequential slices.

---

## Bone Mapping & 4-Weight Quantization (`parahuman-bone-map/1`)

Runtime engines bind animation clips by standard joint name (`mixamorig:Hips` … `mixamorig:RightToeBase`, 22 joints).

For every skin vertex:
1. Walk each of its up-to-8 MPFB2 bone influences up the parent chain in `skeleton.aspack` until hitting one of the 22 mapped joints in `bone-map.json` (e.g., all 15 finger bones roll into `LeftHand`/`RightHand`; twist/helper bones roll into their parent limb/torso bone; `spine_03` rolls into `Spine1`; `breast_l/r` and `h_pec_l/r` roll into `Spine2`).
2. Accumulate weights per target `mixamorig:*` joint index (`0..21`).
3. Keep the top **4** non-zero weights and renormalize so `w0 + w1 + w2 + w3 == 1.0`.

---

## Canonical Portrait Blendshapes & Eye Gaze

All LODs that support facial animation expose 8 standard glTF 2.0 morph targets on `body.skin` in fixed order:

`blink_L`, `blink_R`, `mouth_open`, `mouth_oh`, `mouth_smile`, `mouth_frown`, `brow_up`, `brow_furrow`

- Eye gaze rotates `eye.L` and `eye.R` locally around their eye centers, clamped to `yaw ∈ [-26°, +26°]` and `pitch ∈ [-16°, +16°]`.
- `mouth.interior` is attached to `head` deep behind the throat pocket (`~24 mm` behind the lip slit) to seal MPFB2's rear esophagus opening without protruding during speech.

---

## Character DNA Recipe (`parahuman/1`)

```json
{
  "schema": "parahuman/1",
  "preset": "mpfb-soldier",
  "gender": "female",
  "quality": "medium",
  "surfaceMode": "styled",
  "pose": "portrait",
  "seed": 42,
  "params": {
    "body.gender": 0,
    "body.height": 1.72,
    "body.muscle": 0.48,
    "style.skinTone": "#d8a584",
    "style.eyeColor": "#4b859a",
    "style.hairColor": "#8a502b"
  },
  "faceLayers": {
    "skinMode": "amiga-pixel",
    "eyes": "amiga-heroine",
    "brows": "amiga-heroine",
    "lips": "amiga-heroine",
    "nose": "amiga-heroine",
    "complexion": "amiga-heroine",
    "irises": "amiga-crisp",
    "nearest": true
  },
  "garmentTextures": {
    "top": "amiga-teal-vneck",
    "bottom": "amiga-plum-draped"
  },
  "wardrobe": {
    "hair": "bob-wavy-amiga",
    "boots": "riding-cuffed-amiga",
    "belt": "leather-simple-amiga",
    "pauldrons": "plate-shoulder-amiga",
    "bracers": "plate-vambrace-amiga"
  }
}
```
