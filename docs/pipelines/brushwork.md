# Brushwork: Paint a Parahuman by Rule

- **Code:** `packages/parahuman/src/paint/` (`@asset-studio/parahuman/paint`), editor panel in `packages/editors/src/parahuman-paint.ts`
- **Where:** the **Paint** tab in the Parahuman editor. Not a pipeline stage: it runs live in the browser, and in Node, with no server.
- **Saved as:** `paint` in `parahuman.json` (`parahuman-paint/1`: a style, a seed, the dials that were moved, and the patterns on each garment). Never pixels.

## What it is for

The painterly splat characters look the way they do because of brushwork: strokes that run down a fold, colour broken into neighbouring hues, dark creases, a face built from planes. This gives a Parahuman that quality without copying any picture onto it. It is a set of rules for where strokes go, so it can be adjusted, repeated and fixed, and it follows the body and the clothes when they change.

It does not depend on a body. The rules read a list of surfaces with texture coordinates and a frame of landmarks (`PaintFrame`). No rule names a vertex, a UV island or a basis, so a new body only has to supply the frame (`figure.ts`).

## How it works

| Step | What happens | Where |
|---|---|---|
| **Read the shape** | Each surface is welded, then measured: fine and broad curvature, which way folds run, distance to a free edge, hems, and seams (places where the texture layout is cut but the surface is not). | `relief.ts` |
| **Read the light** | Depth pictures from 72 directions say how open each point is within 35 mm, within 160 mm, and to the sky. | `relief.ts` |
| **Read the face** | A depth picture from the front. The lips part at the sharpest notch between nose and chin, and the lids are followed round the eyeball. Landmarks are only the fallback. | `face.ts` |
| **Cut stencils** | Prints and trims are drawn on the flat cloth as shapes with exact borders. Each texel learns which ink it belongs to, and how much of it at a border. | `stencil.ts`, `motifs.ts`, `edges.ts` |
| **Place strokes** | Three layers (block-in, forms, accents), then drawn lines: lids, lips, brows, creases, stubble, hems, stitching. A stroke is a place, a direction, a size and a colour in 3D. | `strokes.ts` |
| **Mix colour** | In OKLab, from the colour or art already on the part. Broken colour shows in the half-tones; full light and deep shadow stay pure. An open area comes out at the colour that was picked. | `color.ts` |
| **Stamp** | Strokes land on every texel they reach in space, so they cross texture seams. Front to back, skipping what is already covered. | `texels.ts` |
| **Wear** | Paint goes on as copies of the figure's materials. The figure's own are never changed. | `coat.ts` |

A stroke only lands on texels of its own ink. That is what an airbrush stencil does: the brushwork inside a band is as loose as the style, and its edge is as crisp as the texture. Folds, light and broken colour run on across the pattern, since every ink is painted with the same strokes.

Every triangle rolls its own dice from the seed, so moving a slider moves the strokes with the body instead of shuffling them.

## Using it

Tick **Paint this character**, pick a style, then move dials. A quick coat (1024 px skin, 512 px clothes) goes on first and the full one (2048 and 1024) follows when the dials rest. Only the parts a change touches are repainted. After a body or outfit change the paint it had goes straight back on, and is replaced once the new coat is ready.

| Style | Look |
|---|---|
| Oil portrait | Layered strokes along the folds, broken colour in the half-tones. The default. |
| Bold gouache | Few, wide, flat strokes and clear steps between light and dark |
| Dry brush | Thin scratchy strokes, worn and earthy |
| Soft storybook | Gentle blended strokes, clean colour |

- **New strokes** changes the seed: same settings, different strokes.
- **Painted light** is how much light and shadow is in the paint. Lower it for a scene with strong lighting of its own.
- Beard shadow, age lines and cropped hair start from the figure until they are set.
- Garment textures and face layers still work: strokes pick their colours up from them. While paint is on, face layers are composited over flat skin, and brows, lips or beard shadow are not drawn where a layer already has them.
- Settle cloth first. Loose, settled cloth has real folds, and the folds are what the strokes follow.

Felt hats are painted with their own, closer set of colours, because the hues that enliven a coat look like camouflage on something that small. See [Making a hat](../parahuman/hats.md).

### Patterns and trims

The **Patterns and trims** section lists each garment the figure wears.

- **Pattern** covers the cloth: pinstripe, ticking, broad stripe, gingham, tartan, calico sprig, dots, brocade, herringbone tweed, quilting. **Repeat** is its size in millimetres.
- **Trims** follow edges: plain band, piping, braid rows, scallops, points, Greek key, vine, plait, stitching, fur. Pick the edges (neckline, front opening, cuffs, hem, waist, lapels and collar, pocket flaps), then width and inset. Up to 8 a garment, the last on top.
- Colours left alone follow the cloth, so a pattern still suits it after the cloth colour changes.
- A garment with a picked texture keeps it, and the pattern goes over it.
- A pattern lies on the sewing panels, so stripes run true and break at seams the way cut cloth does. It works on garments drafted from panels, not on armour or boots.

### Tailored pieces

Lapels, collars, turned cuffs, pocket flaps and buttons can be real geometry with paint on top. They are in the **Tailoring** section of the Outfit tab, and `outfit.neckline` has a standing and a turned-down shirt collar. See [cloth-drape](cloth-drape.md) for how they are cut. They take the garment's pattern and have their own trim edges. A velvet or accent facing stays plain. Buttons are not painted.

In code:

```ts
import { defaultPaint, figureScene, LivePainter, paintFigure, readFigure } from '@asset-studio/parahuman/paint';

const painter = new LivePainter({ figure: () => human });
painter.set({
  ...defaultPaint('gouache'),
  dials: { dirt: 1 },
  garments: {
    top: { print: { motif: 'sprig', size: 34 } },
    coat: { trims: [{ motif: 'plain', edges: ['lapel', 'cuff'], width: 9, color: '#3c4630' }] },
  },
});
await painter.ready();      // the full coat is on; call painter.refresh() after changing the figure

const figure = await readFigure(figureScene(human));   // or just the pixels
const { surfaces } = await paintFigure(figure!, defaultPaint());
```

`buildParahumanFromRecipe` paints a recipe that has `paint` and returns the painter, which has to be disposed of with the figure. `paintSizes` makes it smaller and faster.

## Exports

A GLB carries the paint as JPEG colour maps, about 5 to 9 MB for a dressed figure with the full coat. **Paint relief** (how strokes catch the light) is a height map. glTF has none, so it shows in Studio and is left out of the file.

## Gotchas

- `Material.clone` drops the shader hooks that hold the eight-weight skinning, and limbs come apart. Use `copyMaterial`.
- Do not keep materials in `mesh.userData`. Exports and `SkeletonUtils.clone` turn it into JSON.
- Code that changes a figure's own materials while it may be painted calls `painter.lift()` first and `painter.refresh()` after.
- A surface whose texture layout overlaps itself cannot hold a stencil: one texel would belong to two places. The older folded collar borrows the shirt's layout and shows comb marks. Use a cut collar with patterns.
- Triangles that face inwards are read as deep shadow and come out nearly black. Check the winding of new geometry before blaming the light.
- Colour patches on cloth are three times longer than wide. Round ones read as camouflage.
- Strokes are grouped into 5 cm regions within each layer. Without that, stamping spends its time on cache misses.
- Modelled hair is not painted. Its strips overlap in the texture, so strokes would land on several at once.
- `measureFaceAnchors` puts the mouth about 2 cm too high on male MPFB2 faces. The painter finds the lips itself, but the mouth cavity and `mouth_open` still use the landmark.

## Dev Log

- 2026-12-26: Hats are painted as formed pieces like shoes (PaintSurface.formed, was shoe), which keeps the chosen felt colour on surfaces that face up. Grown hair carries its own stroke texture and is not repainted.
- 2026-12-26: Lasted shoes are painted as leather with rules of their own (PaintSurface.shoe): chart joins are not drawn as seams, less edge wear, and light set for a small round shape, since the usual rules bleached the toes. The upper gets the full garment texture size, the sole half.
- 2026-12-25: First version, wired into the Parahuman editor, recipes and GLB export. Checked on GNM and MPFB2 with pattern and settled loose cloth, over a catalog tunic and face layers, and through a body switch, a settle, a save and reload. A dressed GNM figure takes about 340k strokes on skin and 30k on clothes. On den-agents under heavy load (load average 40) that is 9 s for the full coat, down from about 17 s before strokes were stamped front to back and grouped by region (stamping 9.2 s to 4.0 s); the quick coat is 6 s for everything and under 2 s for clothes alone. Mean painted colour is within 0.09 OKLab lightness of the picked colour on every garment measured. Not done: modelled hair, a brush for painting by hand, relief in exports. Not measured on an idle desktop.
- 2026-12-25: Stencils, 10 patterns and 10 trims, painted on flat cloth with hard ink borders, and an editor section for them. They replace bands made of strokes along an edge, which smeared into the cloth beside them. Paint also reads the new cut collars, lapels, cuffs and flaps. Checked on two settled 19th-century outfits (a braided skirt, calico blouse and trimmed coat; a tweed coat with pinstripe trousers), and in the editor, where changing a coat to tartan with trims repainted in about 4 s. Those figures take 400k to 720k strokes. Not done: pleats, cravats, patterns on armour.
- 2026-12-25: A buttoned waistcoat takes its **front** trim along the edge of the lap that shows. The two edges under the lap are left out. Checked on a painted three-piece outfit for a man and a woman on GNM.
- 2026-12-25: Guards (`armor.guards.*`) are painted as leather, or as metal with that finish. Their linings wear the same paint and are not painted on their own.
- 2026-12-25: Thick cloth (`garment.<name>.lining`) is not a surface of its own to paint. It wears its garment's paint, so prints and trims run over the edge.
