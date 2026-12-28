# Making a hat

How the hats in `outfit.hat` are made, and how to add another one. Follow the steps in order. A new hat of a known kind takes about ten lines of numbers and no new code.

- **Code:** `packages/parahuman/src/kernel/hatter.ts` (the hats), `skull.ts` (the head they are formed on)
- **Pictures:** `packages/editors/studies/hat-sheet/sheet.mjs`
- **Tests:** `packages/parahuman/test/hair-hats.test.ts`, `packages/editors/test/parahuman-hats.test.ts`

## The idea

A hat is not a model that gets scaled onto a head. It is made the way a hatter makes it: felt is pressed over a block, and the block has the outline of this head. So it fits every body, sits at the same place on every forehead, leaves room for hair, and gets clean texture space for the painter.

A **block** is a small table of numbers for one kind of hat. `buildHat` measures the head, reads the block and builds three parts:

| Mesh | What it is | Material |
|---|---|---|
| `garment.hat` | Crown and brim, one sheet of felt with a thickness at the rim | `hat` |
| `garment.hat.band` | Ribbon, bow or knot, and the ribbon sewn round the rim | `hatBand` |
| `garment.hat.lining` | The dark band inside, seen from below | `hatLining` |

## Is this the right way for your hat?

| Hat | Do this |
|---|---|
| Stiff or soft felt, straw or silk, with a crown and a brim all round: top hat, bowler, slouch, planter's, boater, pilgrim, wide-awake | A new block. Read on. |
| The same, but with something a block cannot say yet: a three-cornered brim, a feather, a cord | A new block and one new optional field. See [When a field is missing](#when-a-field-is-missing). |
| A cap with a peak only in front: kepi, mariner's cap | Not possible with a block today: the brim runs all round. It needs a front-only brim first. |
| Cloth that is gathered or tied: bonnets, mob caps, hoods | Sew it. See [cloth-drape](../pipelines/cloth-drape.md). |
| Fur, feathers, a tail: coonskin, fur cap | A wardrobe mesh. See [wardrobe](../pipelines/wardrobe.md) and [overlays and slots](overlays-and-slots.md). |

## Step by step

### 1. Measure a reference

Find a straight front view and a straight side view, photographs of a real hat if you can. All numbers in a block are **metres on a usual adult head**, where the hat band is **0.18 wide and 0.205 long** (within 1 cm on GNM, MetaHuman and MPFB2). Use the band as your ruler:

`height in metres = height in pixels / width of the crown at the ribbon in pixels × 0.18` (front view; use 0.205 in the side view)

Write down: height of the crown, how its width changes on the way up, width of the brim in front and at the side, how far the brim dips in front and turns up at the sides, height of the ribbon.

The top of the head is about 0.06 over the band. A crown lower than about 0.075 has no room, and is raised for you.

### 2. Copy the nearest block

In `hatter.ts`, add the name to `HATS` and copy the block that is most like yours in `BLOCKS`.

| Start from | For |
|---|---|
| `top-hat` | Tall, straight sides, flat top with an edge |
| `wide-brim` | Tapered crown with a crease, wide brim turned up at the sides |
| `bowler` | Round hard dome, narrow rolled brim, bound rim, bow |
| `slouch` | Soft felt: finger dents, sagging, uneven drooping brim, knotted cord |

For a brim that is folded up or cocked, start from `bowler` (round crown, bound rim) and add a field for the fold.

### 3. Set the numbers

The last column is what the hats so far use. It is a place to start, not a limit.

| Field | What it does | Used so far |
|---|---|---|
| `seat.front`, `seat.back` | Height of the band over the eyes, in front and behind. The band slopes between them, and the brim slopes with it. | 0.064 to 0.068, and 0.022 to 0.03. Lower in front covers the brows. A higher back wears the hat level. |
| `seat.room` | Space between head and felt, for hair | 0.009, soft hats 0.011 |
| `crown` | The outline from the band up, as `[height, share of the band's outline]`. The first row is `[0, 1]`, the last has share `0`. | 7 to 9 rows |
| `edge` | Which row of `crown` ends the side and starts the top. Count from 0. | The row where the outline turns inwards |
| `brim.width` | From the band to the rim | 0.043 to 0.085 |
| `brim.ends` | Share of that width kept in front and behind | 0.8 to 1.04 |
| `brim.dip` | How far the brim drops in front and behind | 0.008 (stiff) to 0.032 (soft) |
| `brim.curl` | How far the sides turn up. Below 0 they hang. | -0.003 to 0.022 |
| `brim.bend` | Where the turn happens: 2.2 (usual) is an even curve, 3 rolls only the rim | 1.8 to 3 |
| `brim.cock` | Left side up and right side down by this much | 0.017 |
| `brim.wave` | Unevenness of a soft brim | 0.014 |
| `ribbon` | Height of the ribbon | 0.013 to 0.029 |
| `tie` | `bow` or `knot` on the left side | |
| `bound` | Width of a ribbon sewn round the rim | 0.0055 |
| `crease` | Depth of the crease from front to back along the top | 0.022 to 0.031 |
| `dents` | Thumb marks: `turn` in degrees (0 front, 90 left), `up` over the band, `depth`, `width` | 0.012 to 0.022 deep, 0.03 to 0.04 wide |
| `sag` | How far soft felt hangs out of round | 0.008 |

Rules for the `crown` rows:

- **Straight parts need two rows, curves need many.** Put rows where the outline bends. An evenly spaced dome shows corners at the shoulder.
- **Keep the first row above the ribbon** (0.028 or higher). Below it the side is plain and stiff, so ribbon and lining lie flat. Sagging starts above it.
- **A sharp edge** (top hat) is three rows within 5 mm. **A soft one** is spread over 2 cm.
- **A slight waist or swelling** (1.01 to 1.015) is what makes a hat look blocked by hand and not turned on a lathe.
- **Make soft hats uneven on purpose.** Two dents of equal size at equal angles look machined. The slouch has them at 40 and -36 degrees, with different depths, and a shallow one behind.

### 4. Name it everywhere

| File | What to add |
|---|---|
| `packages/parahuman/src/kernel/hatter.ts` | `HATS`, `BLOCKS` |
| `packages/parahuman/src/params.ts` | `HatStyle`, and `{ value, label }` in the options of `outfit.hat` |
| `packages/editors/src/parahuman-hats.ts` | Its first colour in `HAT_COLORS`. Every hat needs its own, no two alike: the editor tells by it whether somebody chose the colour. |
| `packages/parahuman/src/kernel/builder.ts` | Only if it shines: `materials.hat.roughness`. Felt is 0.92, silk plush 0.55. |
| `docs/parahuman/overlays-and-slots.md`, `docs/pipelines/wardrobe.md` | The lists of hats |

Hair, wigs, paint, export, first person view and light copies need nothing. They go by the parts and by `hatRoom`.

### 5. Look at it

```bash
node packages/editors/studies/hat-sheet/sheet.mjs --hats my-hat --basis gnm,metahuman --hair short,low-bun
```

This draws each hat, in its own colour, from the front (turned 30 degrees), the left, the back and from above into `workspace/hat-sheet/sheet.png` in under a minute, from the sources, with no build and no server. Without `--hats` it draws them all. It needs the body packs (`PARAHUMAN_PACK_DIR` if they are elsewhere) and Playwright. If Playwright is not installed here, point `PLAYWRIGHT_MODULE` at a copy of `playwright` or `playwright-core`.

Other options: `--paint`, `--gender 0`, `--quality low`, `--params '{"outfit.hatCrown":0.5}'`, `--views '[[turn, distance, down, lift], …]'`, `--out file.png`. Useful views: `[0,1.25,0.08,0.05]` straight from the front, to lay beside a reference; `[0,1.25,1.6,0.05]` from high up, for the outline of the brim; `[60,0.6,0.35,0.09]` close.

Put the sheet next to your reference, change numbers, and draw it again. Expect three to six rounds. Look at it in this order:

1. **Outline from the side.** Would you know the hat from its shadow? If it could be mistaken for one that is already there, exaggerate what makes it different. The first slouch looked like the wide brim until its crown came down 1.6 cm and its brim drooped.
2. **Seat.** Brows visible, ears free, the band sloping down to the back.
3. **Edges, close up.** Dark ticks on the side of the crown are lining coming through. Blotches along the rim are felt coming through the binding.
4. **Hair.** `short`, `low-bun` and `loose` between them find most trouble. Look at where the brim meets the ribbon.
5. **Extremes.** Crown at 0.5 and 1.5, brim at 0.4 and 1.6, quality `low` and `high`.

### 6. Paint it

Draw the sheet with `--paint`. The painter treats a hat as *formed* cloth (`formed` in `paint/figure.ts`), and nothing has to be set up. Two rules in `paint/strokes.ts` came out of these hats:

- **Felt has its own, closer colours** (`FELT`). The rose and olive that enliven a coat look like camouflage on something as small as a hat.
- **Open areas are not lit twice.** A hat is open to the sky all over, so `FORMED.open` brings it back to the colour that was picked.

If a painted hat looks wrong, first look at it without paint. Streaks that bend or crowd together are a layout problem, and dark blots are a shape problem.

Choose a colour a little lighter than you want: strokes and shadow take it down. Near-black needs some brown or blue in it, or the brushwork cannot be seen.

### 7. Test it

```bash
pnpm exec vitest run packages/parahuman/test/hair-hats.test.ts packages/editors/test/parahuman-hats.test.ts
```

The tests go through `HATS`, so a new hat is covered as soon as it has a name. They check on GNM, MetaHuman and MPFB2 that:

- short hair, buns and loose hair stay under the felt and the brim
- the head stays under the crown at any slider setting
- ribbons lie outside the felt and the lining inside
- the layout has no folds and stays in the unit square
- it is under 3,000 triangles at `medium`
- it has a colour of its own

If one fails for your hat, change the block, not the test. A timeout is not a failure: each new hat makes the loops longer, and this machine is often busy.

Then run the checks in `AGENTS.md`. Build before `pnpm typecheck`, because the editors read the built types of `@asset-studio/parahuman` and will not know the new name. Afterwards add a line with `./bin/studio pipeline note wardrobe "…"`, and commit.

## When a field is missing

Add an optional field to `Block`, so that the other hats stay exactly as they are. Check that by comparing their positions before and after.

Everything is made of rows that run once round the hat. A `Row` says, for a turn round the head, how far **out** from the band and how far **up** a point lies, and where it is in the layout. `place` turns that into a point on this head. `turn` is 0 at the front, a quarter circle at the left side and half a circle behind.

A new shape is usually one more term in `out` or `up`:

- of the crown, in `crown()`. `creased`, `pressed` and `sagged` are examples.
- of the brim, in `brim()`. `f` runs from 0 at the band to 1 at the rim, and `sides` is 0 in front and behind and 1 at the sides.

**A brim that is folded up needs more than one term**, because it turns about a hinge: it rises and comes in at the same time. This is how a tricorne was made to try out this guide:

```ts
// 1 at the forehead and at the two corners behind, 0 half way between them.
const point = (1 + Math.cos(3 * turn)) / 2, stands = angle * (1 - point ** 2), past = Math.max(0, f - hinge) * w;
out: f * w - past * (1 - Math.cos(stands)) + below * Math.sin(stands),
up: past * Math.sin(stands) + (/* the other terms */) * size - below * Math.cos(stands),
```

- `below` is the thickness of the felt. It has to tilt with the flap, or both faces fall together on a steep one. The same goes for the offsets of the binding.
- The fold needs a row of its own in `steps`, in the short list for low quality as well.
- With 40 or 64 columns the corners behind fall between two columns. That is fine for soft points and shows on sharp ones.

Trimmings that lie on the ribbon use `ribbon.pad`, a small padded patch with its rim tucked in. The bow is three of them.

Things to keep to:

- **Work in the hat's own measures.** Multiply lengths by `size`, and heights on the crown by `tall`. A number without either is wrong on a child.
- **Give rows upwards.** The sheet faces outwards when its rows climb: for the top of a brim that is from the rim to the band, for the underside from the band to the rim.
- **Two sheets that lie on each other must bend at the same places.** Between rows the felt is straight. Ribbon laid on a curve between two rows sinks into it. That is why the brim gets a row where the binding ends.
- **What goes over the crown must follow it.** Ask `at(height)` how far out the side is there.
- **Whatever lowers the top must be in `lowest()`** as well, or the head comes through on a low crown.
- **Use slow waves for unevenness** (2 or 3 to a turn). Low quality has 24 columns, and noise turns into spikes.
- **Whatever makes the brim wider anywhere must go into `rim`** too, or the discs of the layout overlap.
- **Every new part needs its own place in the layout.** The felt fills a unit square: crown side as a strip, the two faces of the brim and the top of the crown as discs. The ribbon has a square of its own: ribbon from 0.05, binding from 0.3, bow or knot from 0.45 up.

## What went wrong before

| What you see | Cause | Now |
|---|---|---|
| Head through the top of a low crown | The slider went lower than the head | `lowest()` stops it |
| Dark ticks or a black collar inside a low crown | The lining was a straight tube | It follows the crown and ends below the first row |
| Brown blotches on the binding | No felt row under its inner edge | The brim has a row at `bound` |
| Hair through the brim beside the ribbon, only with loose hair | Loose hair is combed for the shoulders. Tests that grow hair without a body never see it. | `pressUnder` right at the band. Test on whole figures. |
| Loose hair with a shelf under the brim | It was pressed from 5 cm below the band | For loose hair it starts at 2.2 cm |
| Bow hidden behind the brim | Ribbon too low for a brim that rolls up | A higher ribbon, a little less `curl` |
| White top on a black silk hat, seen against the light | Roughness 0.42 | 0.55 |
