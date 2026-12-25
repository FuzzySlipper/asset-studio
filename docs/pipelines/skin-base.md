# Stage `skin-base` — Paint the Skin by Rule

- **Kernel:** `packages/parahuman/src/skin/` (TypeScript: anatomy fields, rules, styles, line sets, PNG) reached through `apps/node-worker` (`parahuman.skin_paint`, `parahuman.skin_lines`, `parahuman.skin_style`); `internal/pipelines/skinbase/` (Go) is the stage wrapper
- **Inputs:** `parahuman.json`, `orbit/vdtm/parametric_parts.json`; optionally `orbit/vdtm/texture.png` (the baked art) and a line set (`packages/parahuman-data/packs/skin-lines.aspack` by default)
- **Outputs:** `orbit/skin/skin_base.png`, `orbit/skin/art_mask.png`, `orbit/skin/skin.json`; with baked art also `orbit/skin/skin_texture.png`
- **Optional.** Nothing depends on it, and it changes nothing outside `orbit/skin/`. No later stage reads its output yet.

For painted skin, faces and clothes that can be adjusted live on any body, see [brushwork.md](brushwork.md).

## What it is for

Transferring a turnaround onto the mesh repaints the same ordinary human details (shading, muscle, knees, underwear) for every character, and every character inherits that transfer's smears. This stage paints those details from rules instead, so they come out the same way on every body and follow the body's sliders.

It keeps three things apart:

| Layer | What it holds | Where |
|---|---|---|
| **Anatomy fields** | Per-vertex numbers that say where things are: occlusion, form light, creases, muscle bellies and grooves, blush zones, underwear, head, hands and feet. Not a matter of taste. | `fields.ts` |
| **Rules** | How fields, the character's sliders and a seed combine: muscle is drawn by how defined the body is, blush and value drift vary with the seed, cloth hides the anatomy under it. | `paint.ts` |
| **Style** | How it is drawn: field weights, the colour ramp, the tone curve, blush and cloth colours, line strength. One JSON file. | `default-style.json`, `--style` |

A fourth, optional layer is a **line set**: the drawn layer of a piece of art (muscle separations, bony landmarks, small highlights), lifted from the art once and reused on bodies sharing its basis. Untagged older line sets belong to MPFB2. GNM skips them to avoid painting their strokes on unrelated UV islands.

The offline stage paints faces as plain skin. A face is a likeness, so it stays with art transfer: `skin_texture.png` keeps the baked art on the head and on every part that is not skin.

In Parahuman and Motion Studio the live painter also supports GNM. It builds anatomy fields and texture coordinates on the selected body. Existing HM08 face layers register to the GNM eyes and chin using the front-facing donor surface, then fade at the temples. Iris paint stays on the eyeballs. The live GNM preview uses 32 occlusion directions at 256 px. The offline stage keeps the original 160 directions at 512 px. Use the editor GLB command for the composited project wardrobe and faces.

## Usage

```bash
# Paint the body in parahuman.json (seed 1, briefs, default style and line set;
# skin tone from the asset's baked art when it has some)
studio pipeline run <asset-dir> skin-base
```

```bash
# Another character from the same rules
studio pipeline run <asset-dir> skin-base --seed 7 --underwear briefs+top
```

```bash
# Author a line set from this asset's baked art (needs vdtm-texture to have run)
studio pipeline run <asset-dir> skin-base --lift-lines packages/parahuman-data/packs/skin-lines.aspack
```

| Flag | Default | Effect |
|---|---|---|
| `--seed N` | `1` | Variety inside the rules: slow value drift, blush strength per zone, moles, how the line set sits and how strong it is from place to place. The same seed repaints the same texture, byte for byte. |
| `--underwear` | `briefs` | `briefs`, `briefs+top` (adds a chest band placed from the bust) or `none`. |
| `--tone` | `art` | `art` fits the style's colour ramp to the skin tone of the baked art, so the painted body meets the art's head (see Tone matching). `style` keeps the style's own ramp. Without baked art there is nothing to read and the style's ramp is used either way. |
| `--lines FILE` | the default set | A line set `.aspack`, or `none` for the shaded base alone. With no flag and no default set built, the base alone is painted and the report says `"lines": null`. |
| `--style FILE` | bundled | A style JSON (see below). |
| `--size N` | the art's size, else `2048` | Texture edge. A size that differs from the baked art's writes no `skin_texture.png` (and removes one left by an earlier run). |
| `--lift-lines FILE` | off | Switches the run from painting to authoring: writes a line set to `FILE` and a preview to `orbit/skin/lines_preview.png`. |

`orbit/skin/art_mask.png` is white where a texel should come from art (the head, and all non-skin parts) and black where the rules own it.

## How it works

**Fields** are computed on the active kernel's welded skin mesh (13,380 vertices on MPFB2 or 31,750 on GNM), in four morph evaluations and three occlusion passes:

- `ao`: depth buffers from 160 directions. `light`: a key from above and from whichever way the surface faces, so front and back are lit alike. `crease`, `form`: how far the surface sits inside its own smoothed copy.
- Muscle fields come from two twins of the body, made lean, one with no muscle and one with all of it: where the surface rises (`belly`), stays behind (`groove`), creases (`cut`), and how the key light and occlusion change between them (`mlight`, `mao`).
- `nipple` is where the nipple slider moves the surface. `blush`, `briefs`, `waistband`, `top`, `head`, `extremity` come from the pack's landmarks and regions.
- Fields are computed in a **paint pose**: arms lowered to 12 degrees from vertical. The kernel's rest pose holds them 39 degrees out, which opens the armpit and lights the inner arm, and art is not drawn that way.

**Painting** happens in the mesh pack's own UV layout, which is also shared by every body. An export moves those UVs into one tile of its atlas; `parametric_parts.json` records the tile (`uvRect`) and the bounds it came from (`uvSource`), and the painted skin is moved the same way. Eyes and brows get flat colours.

**Styles.** `shade = sum(weight x field)`, with the muscle fields scaled by `definition = clip((muscle + 0.6 heroic - 0.25) x 1.6, 0, 1.3) x (1 - 0.75 fat)` relative to the style's reference body, capped at `muscleMax`. Shade is mapped onto the colour ramp through `shadeEdges`, the quantiles of shade on the reference body. `fieldScales` and `shadeEdges` are measurements, not choices: after changing weights or the reference, re-measure with the worker's `parahuman.skin_style` (`{style, out}`) and commit the result. A test fails when the bundled style is out of step with the kernel.

The bundled style's ramp, `ao` and `light` weights were fitted to the bare-body ranger's art (r² 0.45); its muscle weights (`mlight` 0.4, `mao` 0.12, `cut` 0.1) were set by hand, because the fit gave them nothing.

**Tone matching.** With baked art and `--tone art` (the default), the stage lifts the art's skin tile back into the pack's UV layout at 512, paints a probe of the same body with the unmatched style, and compares the two texel for texel. Only the ramp moves, as `ramp' = 255 x (ramp / 255)^gamma x tint`; the drawing stays the style's.

- A bake fills skin the art never reached (under clothes, behind hair) with the nearest painted colour, which leaves runs of identical texels. A texel that equals both neighbours along any of the four lines through it is counted as fill and ignored, as is anything near black.
- **Bare body** (at least 60% of the body's skin holds art): `source: "body"`. Gamma comes from the 15% and 85% luminance quantiles of art against probe on the body, held to 0.6 to 1.8; the tint puts the probe's median on the art's, per channel.
- **Dressed body**: `source: "face"`. The tint comes from the front of the face (chin to hairline) and gamma stays 1, because a face cannot say how the body is shaded.
- Either way the sample is narrowed to texels near the art's commonest hue, which drops hair, brows, lips and cloth bleed. With fewer than 800 usable texels the style's ramp is kept and the report's message says why.

`skin.json` records what was read under `result.tone` (`source`, `gamma`, `tint`, `sampleShare`, `bodyPainted`); `null` means the style's ramp was used.

**Line sets** are RGB images in the pack's UV layout: 128 leaves the skin alone, darker draws a line, lighter a highlight (range 0.55 to 1.30 of the skin). Lifting divides the art by a blurred copy of itself (sigma 14 texels at 2048) and keeps the result only where art can be trusted: off the cloth and the head, short of the hands and feet, and out of places a turnaround shows edge-on (occlusion below 0.45 to 0.65: armpits, the flank under the arm, the inner thigh), where projected art smears. When painting, the layer is applied as `skin x lines^k`, with `k` rising with the body's definition and local muscle form and varying with the seed.

Line sets are build outputs, like the other packs: gitignored, and rebuilt with `--lift-lines` from any bare-body asset that has been baked.

## Measured (bare-body ranger, 2048, 2026-12-08)

| | |
|---|---|
| Stage run, paint | 5.1 to 5.5 s (fields 2.4 to 2.7 s, painting 0.7 s, the rest worker start-up and PNG); tone matching adds about 0.2 s (5.55 s against 5.38 s with `--tone style`) |
| Stage run, `--lift-lines` | 4.6 to 4.8 s |
| Line set | 828 KB, 19% of skin texels drawn |
| Skin triangles with a texel of their own at 2048 / 1024 / 512 | 98.7% / 91.2% / 72.5% (the rest are painted through their neighbours' padding) |
| Texels showing skin, padding included | 65% of the texture |
| Field scales against the Python prototype | six of seven within 13%; `mao` 25% higher (not traced; the prototype measured occlusion on the posed export, eyes included, where this measures the skin alone in the paint pose) |

The Python prototype this replaced took about 14 s per body.

Tone matching (2026-12-08):

| Art | Read | Wanted |
|---|---|---|
| Bare ranger, its own art (the style's reference) | body, gamma 1.037, tint 0.988 / 1.013 / 1.031, 96% of the body painted | gamma 1, tint 1 |
| Same art darkened (gamma 1.55, tint 0.9 / 0.8 / 0.72) | body, gamma 1.523, tint 0.882 / 0.784 / 0.718 | as applied |
| Same art made paler (gamma 0.8) and greener (gamma 1.1) | body, gamma 0.829 and 1.154 | 0.8 and 1.1 |
| Dressed ranger (`vdtm_smoke_ranger`, the only real dressed bake to hand) | face, tint 0.893 / 0.843 / 0.826, 29% of the body painted, sample 4% of skin texels | judged by eye: the neck no longer steps paler than the head |

## Gotchas

- **A line set is one drawing.** Seeds slide it by up to 10 texels and vary its strength, but two characters with the same line set have recognisably the same lines. Variety here needs more line sets, not more seeds.
- **A lifted line set still carries some of its art's smears.** The trust masks remove the worst (armpits, flanks, hands, feet); streaks remain on the inner thigh and the side of the torso. `orbit/skin/lines_preview.png` shows exactly what was kept. There is no import path for a hand-edited preview yet.
- **Very muscular bodies shade heavily.** At `muscleMax` 1.8 the chest and upper arms of the warrior and soldier presets turn blotchy; the bundled style caps it at 1.4, which is softer but still the weakest part of the base.
- **Tone matching is tested on little real art.** It recovers known retones of the bare ranger's art, but only one real dressed bake was available. Check the neck in `skin_texture.png`; if it is off, pass `--tone style` with a style whose ramp fits, and note the case in the Dev Log.
- **A dressed body takes its tone from the face alone.** The sample is small (4% of skin texels on the ranger), is lit the way the face was drawn, and can be pulled by a beard, face paint or a fringe. The art's neck is often shaded darker than its face, so the painted neck can still read slightly lighter or darker than the art's own.
- **Fill is recognised by exact repeats.** Flat cel art with large single-colour areas looks like fill and is ignored; such art falls back to the style's ramp. Fill that the bake smeared from cloth onto skin as a streak (not a flat run) is not caught by the repeat test; the hue filter removes it only when its hue is far from skin.
- **An export's tile is recorded to four decimals,** so art lifted back from it sits up to about a third of a texel off at 2048. That is harmless for tone and line lifting, and worth knowing before anything compares art and paint edge for edge.
- **The texture does not depend on the pose.** Fields are computed in the paint pose whatever `parahuman.json` says, so shading does not follow a raised arm.
- **Old parts files.** `uvSource` was added to `parametric_parts.json` on 2026-12-08. Without it, only a whole medium-quality skin can be placed (its bounds are the pack's); a dressed or low-quality export from before then fails with a message asking for a new export. Re-run `parahuman-proxy`.
- **Cloth and armour parts are left mid grey** in `skin_base.png`. Use `skin_texture.png` when the asset has baked art.
- Not wired into the live editor, and no later stage consumes `skin_texture.png`.

## Dev Log

- 2026-12-23: The live face compositor now softens complexion masks, reduces repeated blush and shade buildup and filters the projected layer samples with premultiplied alpha. GNM v4 uses welded lip landmarks for expressions and face registration. Beard placement measures the fitted cheek and chin surface. Checked six Wandering pairs.
- 2026-12-22: Paint on the active kernel UVs and skin topology. On both Wandering fits the 512 px atlas covers 181,866 texels. Checked the five character layers plus irises through the live compositor and Motion recipe path. Skip HM08 line sets on GNM. The painter and the VDTM head mask follow the selected basis.
- 2026-12-10: Added modular canonical-UV Parahuman Face & Skin Layer system: workers/py/vdtm_math/face_layers.py (zoomed 2x2 clay face closeup with real 3D sclera/iris/pupil landmarks -> 1-call NB3 paint -> tone-adaptive canonical-UV decomposition into eyes, brows, lips, nose, complexion + procedural irises & complexion extras), packages/parahuman-data/faces/ (22 reusable layers across amiga-heroine, amiga-veteran, painterly-classic + freckles/scar/rosy/war-paint + 3 iris styles), Go /parahuman-data/faces/ static route, and live browser Face & Skin Layer Compositor (packages/editors/src/parahuman-faces.ts) wired into Parahuman Studio's Style tab so all body/head/face sliders remain 100% live. Also added hard post-solve UV-seam midpoint welding in nedo_drape.py (side seam gap 6.7mm -> 0.000mm).
- 2026-12-08: Masked dilated nipple halo out of liftLineSet (lines.ts) and damped lineSet over nipple + softened shaded areola blend (paint.ts) to eliminate double nipples; re-lifted skin-lines.aspack and tightened random male chestShape in presets.ts below 0.25 bust gate.
- 2026-12-08: Tone matching: with baked art the style's colour ramp is fitted to the art's skin tone (new --tone art|style, default art; packages/parahuman/src/skin/tone.ts, matchStyleToArt). Bake fill is recognised by exact colour repeats and ignored. Bare bodies (60% or more of body skin painted) give a luminance gamma and a per-channel tint; dressed bodies give a tint from the face only. Measured: the bare ranger against its own art reads gamma 1.037, tint 0.988/1.013/1.031 (wanted 1 and 1); a synthetic darkening of gamma 1.55, tint 0.9/0.8/0.72 reads 1.523, 0.882/0.784/0.718; the dressed vdtm_smoke_ranger reads from the face, tint 0.893/0.843/0.826 on 4% of skin texels, with 29% of the body painted. Adds about 0.2 s to a 5.4 s run. Only one real dressed bake was available to test on. Not done: live editor, a consumer for skin_texture.png, importing a hand-edited line set.
- 2026-12-08: New stage. Rule-based skin ported from the Python prototype to packages/parahuman/src/skin (fields, rules, style JSON, line sets, PNG codec) with worker commands parahuman.skin_paint / skin_lines / skin_style. Painted in the mesh pack's own UV layout and moved into the export's skin tile. Bare-body ranger at 2048: 5.1-5.5 s per stage run (fields 2.4-2.7 s, painting 0.7 s) against about 14 s in the prototype; line set lifted from the ranger art is 828 KB with 19% of skin texels drawn. Lift masks hands, feet and occlusion below 0.45-0.65, which removed the armpit smears and most of the flank ones; side-to-side averaging was tried and left off by default because it softened every line. muscleMax 1.4 (was a fixed 1.8) after the warrior and soldier presets shaded blotchy. Not done: live editor, a consumer for skin_texture.png, matching the art's skin tone, importing a hand-edited line set.
