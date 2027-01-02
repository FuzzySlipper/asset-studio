"""
Paints first-person arms and held things: each material is a short ramp of colours from dark to light, and a texel takes
one of them, by how it is lit, its own small forms, its folds and its grain. Nothing here knows a game: ramps and amounts
come from the recipe.
"""
import numpy as np

BAYER = np.array(((0, 8, 2, 10), (12, 4, 14, 6), (3, 11, 1, 9), (15, 7, 13, 5)), dtype=np.float32) / 16 - .47
# What a material is when its recipe says no more than its ramp. `tone` is its middle, 0 the darkest colour and 1 the
# lightest; the rest move a texel from there. `light` is painted-in light: leave it low where the game lights the arms.
USUAL = {"tone": .5, "light": .2, "detail": .3, "folds": 0, "foldCell": [.09, .09, .016], "grain": 0, "grainCell": .00125, "dither": .08,
         "rings": 0, "rough": .85, "metal": 0}
# The rings of mail, as steps of the ramp in dotted rows that step sideways: anything bolder draws as a chequerboard.
RINGS = np.array(((1, 0, 0, 0), (-1, 0, -1, 0), (0, 0, 1, 0), (0, -1, 0, -1)))


def ramp(colours):
    return np.array([[int(c.lstrip("#")[i:i + 2], 16) for i in (0, 2, 4)] for c in colours], dtype=np.float32) / 255


def inside(image, here, radius):
    """`image` blurred over the texels `here` alone."""
    weight = here.astype(np.float32)
    total = image * weight
    for _ in range(2):
        for axis in (0, 1):
            total = sum(np.roll(total, shift, axis) for shift in range(-radius, radius + 1))
            weight = sum(np.roll(weight, shift, axis) for shift in range(-radius, radius + 1))
    return total / np.maximum(weight, 1e-6)


def clusters(steps, here):
    """`steps` with lone texels gone: each takes the median of itself and its four neighbours, which keeps thin lines."""
    around = [steps]
    for shift in (-1, 1):
        for axis in (0, 1):
            around.append(np.where(np.roll(here, shift, axis), np.roll(steps, shift, axis), steps))
    return np.median(around, axis=0).astype(int)


def lattice_noise(points, cell, seed):
    """Smooth noise from 0 to 1 at `points` (N, 3), its features about `cell` across on each axis."""
    grid = np.random.default_rng(seed).random((64, 64, 64))
    scaled = points / cell
    low = np.floor(scaled).astype(int)
    t = scaled - low
    t = t * t * (3 - 2 * t)
    total = np.zeros(len(points))
    for corner in range(8):
        offset = np.array([corner & 1, corner >> 1 & 1, corner >> 2 & 1])
        at = (low + offset) % 64
        total += np.prod(np.where(offset, t, 1 - t), axis=1) * grid[at[:, 0], at[:, 1], at[:, 2]]
    return total


def paint(materials, kinds, light, detail, along):
    """
    The painted sheet, sRGB 0-1, and its occlusion, roughness and metal, empty texels filled in. `kinds`
    names each texel's material (empty where no mesh is), `light` is how squarely it faces the light (-1 to 1), `detail` its
    own texture's value (0 to 1) and `along` where it lies on its limb, the last axis down it (metres).
    """
    high, wide = kinds.shape
    tiled = lambda small: np.tile(small, (high // 4 + 1, wide // 4 + 1))[:high, :wide]  # noqa: E731
    out, maps, filled = np.zeros((high, wide, 3), np.float32), np.ones((high, wide, 3), np.float32), kinds != ""
    unknown = set(np.unique(kinds)) - set(materials) - {""}
    if unknown:
        raise SystemExit(f"the recipe paints with materials it does not describe: {sorted(unknown)}")
    for kind, asked in materials.items():
        here = kinds == kind
        if not here.any():
            continue
        m, colours = USUAL | asked, ramp(asked["ramp"])
        tone = m["tone"] + inside(light, here, 1) * m["light"]
        if m["detail"]:
            # Small forms only: what the texture is against its own surroundings, as a share of it.
            around = inside(detail, here, 6)
            tone = tone + np.clip((detail - around) / np.maximum(around, .05), -1, 1) * m["detail"]
        points = along[here]
        if m["folds"]:
            # Folds run slantwise round the limb, so they never read as rings.
            slant = points + np.stack([np.zeros(len(points)), np.zeros(len(points)), points[:, 0] * .35], axis=1)
            tone[here] += (lattice_noise(slant, np.array(m["foldCell"], float), 7) - .5) * 2 * m["folds"]
        steps = tone * (len(colours) - 1) + tiled(BAYER) * m["dither"]
        steps = clusters(np.clip(steps, 0, len(colours) - 1).round().astype(int), here)
        if m["grain"]:
            # Grain goes on after the clean-up, which would take it for stray texels.
            speck = lattice_noise(points, np.full(3, m["grainCell"]), 11) * .6 + lattice_noise(points, np.full(3, m["grainCell"] * 4), 13) * .4
            steps[here] += np.round((speck - .5) * 2 * m["grain"] * (len(colours) - 1)).astype(int)
        if m["rings"]:
            steps = steps + tiled(RINGS)
        out[here] = colours[np.clip(steps[here], 0, len(colours) - 1)]
        maps[here] = (1, m["rough"], m["metal"])
    # A texel beside an island takes its colour, so the nearest sample at its edge never reads the empty sheet.
    for _ in range(3):
        grown = filled.copy()
        for axis, shift in ((0, 1), (0, -1), (1, 1), (1, -1)):
            near = np.roll(filled, shift, axis) & ~grown
            out[near], maps[near] = np.roll(out, shift, axis)[near], np.roll(maps, shift, axis)[near]
            grown |= near
        filled = grown
    # The rest takes the sheet's average: a game that shrinks the sheet mixes it into the islands.
    if filled.any():
        out[~filled], maps[~filled] = out[filled].mean(axis=0), maps[filled].mean(axis=0)
    return out, maps
