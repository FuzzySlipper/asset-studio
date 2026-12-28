# Light Copy

Not a stage: makes a light copy of a finished figure for crowds. It keeps the skeleton, the clips and the
moving face (blinks, mouth shapes), and gathers the paint of all the clothes into one picture.

```bash
studio parahuman light-copy figure.glb --out figure-light.glb
studio parahuman light-copy figure.glb --out figure-light.glb --triangles 16000 --picture 1024 --json
```

| Flag | Default | Meaning |
| --- | --- | --- |
| `--triangles` | 24000 | About how many triangles the whole figure may have. The result is a little under. |
| `--picture` | 2048 | Greatest width of the shared picture. It comes out smaller when the paint fits. |
| `--jpeg-quality` | 95 | Quality of the shared picture. 0 keeps a lossless PNG. |
| `--keep-paint` | off | Leave painted shadow strokes on the lids and lips. They show as blots when the face moves. |

The original is never written to. Any skinned GLB will do: MetaHuman, GNM and MPFB2 figures have been tried.
The library is `makeLightCopy` in `@asset-studio/parahuman/light` and needs no server.
For cloth that can come into view between sampled poses, pass `keepCovered: ['garment.trousers']`
to the library with the relevant part names. Those surfaces skip hidden triangle removal and still
share the triangle budget. Linings and stitching are dropped as usual.

## What it does

1. **Tells the parts apart** by the names of their nodes and materials (skin, eyes, teeth, hair, brows). Everything else
   is cloth, and is judged by shape alone. Linings, stitching and laces are dropped. So are brows that are also painted on the skin.
2. **Takes out what nobody sees**, at rest and through the clips, plus the lids and mouth in each face shape.
3. **Thins the rest.** The head gets a third of the triangles, hair up to half as it needs, hands 8.5%. All clothes and the
   remaining skin share one allowed loss of shape. Small pieces, collars and the seams between panels are held tighter.
   No point is moved, so weights and shapes stay exact. Points where the lids and lips meet are kept.
4. **Moves the paint** of opaque parts to one picture, by real size, with extra for the face. Hair, see-through parts and
   repeating tiles keep their own material.

The report lists every piece with its loss of shape in millimetres. Read that before trusting a smaller budget.

## Limits

- Normal and roughness maps of parts moved into the shared picture are left out, and the report says so.
- Below about 14,000 triangles, or on a figure that is already light, lips and brows start to break up.
- Faults of the original stay: a lid that does not close there will not close here.
- Compressed GLBs (Draco, meshopt, KTX2, WebP) and pictures in separate files are refused.

## Dev Log

- 2026-12-27: Added the library option keepCovered for parts exposed between sample poses. The original visibility pass trimmed the inside of a trouser leg under a moving coat. Keeping garment.trousers through visibility culling, then simplifying it as usual, left just the waist and two hems on both Wandering fits at 14,627 and 14,634 triangles per wardrobe piece, within 14,800. Defaults and CLI flags are unchanged.
- 2026-12-27: First version, replacing a one-off script. Measured on the five painterly MetaHuman figures: 138,641-170,839 triangles to about 23,900, 19-23 draws to 4, 21.5-28.7 MB to about 5.2 MB, 15-26 s each on a busy workstation. An MPFB2 figure went from 44,140 to 23,903 triangles and a GNM one from 37,422 to 15,860.
