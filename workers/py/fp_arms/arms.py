#!/usr/bin/env python3
"""
Turns Parahuman bodies on the first-person rig into a game's first-person arms: cut down to what the view shows, dressed
with sleeves and cuffs grown on the body itself, painted on one sheet of even texels, and fitted to one shared skeleton so
every set plays the same clips.

`studio motion arms` runs this after it has exported each set's body and put it on the rig:

  arms.py RECIPE.json BODIES_DIR OUT_DIR [--set NAME ...]      BODIES_DIR holds one SET.glb a set

The recipe is described in docs/motion/first-person-standard.md.
"""
import argparse
import io
import json
import sys
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent))
import glb  # noqa: E402
import paint  # noqa: E402

FINGERS = ("index", "middle", "ring", "pinky", "thumb")
UPPER = ("upperarm", "upperarm_twist_01", "upperarm_twist_02")
FORE = ("lowerarm", "lowerarm_twist_01", "lowerarm_twist_02")
PALM = ("hand", *(f"{f}_metacarpal" for f in FINGERS[:4]))
ARM = (*UPPER, *FORE, *PALM, *(f"{f}_0{i}" for f in FINGERS for i in (1, 2, 3)))
LEG = ("thigh", "calf", "foot", "ball")
# Where the meshes start: this share of the way down the upper arm and the thigh, out of any clip's view.
FROM = {"upperarm": .12, "thigh": .3}
# How far the skin runs on under what covers it (metres): the rest is never seen and would poke through.
UNDER = .035
# How much coarser than the arms the legs are painted: a kick shows them for a moment and at a distance.
COARSER = {"legs": 3, "boots": 2.5}
KIND_OF = (("skin", "skin"), ("garment/trousers", "legs"), ("garment/", "garment"), ("bracers/", "bracers"), ("boots/", "boots"))
# A grown sleeve's sides round the limb and the longest step between its rings (metres).
SIDES, STEP = 18, .018
# About how far it is round a gloved wrist (metres), for a band's dashes.
WRIST_ROUND = .18


def unit(v):
    return v / np.maximum(np.linalg.norm(v, axis=-1, keepdims=True), 1e-9)


class Body:
    """One Parahuman on the first-person rig, at rest: its joints and its parts."""

    def __init__(self, path):
        self.doc, self.blob = glb.read(path)
        skin = self.doc["skins"][0]
        self.joints = [self.doc["nodes"][j]["name"] for j in skin["joints"]]
        bind = glb.values(self.doc, self.blob, skin["inverseBindMatrices"]).reshape(-1, 4, 4).transpose(0, 2, 1)
        self.at = {name: np.linalg.inv(m)[:3, 3] for name, m in zip(self.joints, bind.astype(float))}
        turns = glb.rest_turns(self.doc, self.blob)
        self.turn = {self.doc["nodes"][j]["name"]: turns[j] for j in skin["joints"]}
        parents = {c: n["name"] for n in self.doc["nodes"] for c in n.get("children", [])}
        self.parent = {self.doc["nodes"][c]["name"]: name for c, name in parents.items() if self.doc["nodes"][c]["name"] in self.at and name in self.at}
        self.extras = {k: v for k, v in self.doc["asset"].get("extras", {}).items() if k in ("rigProfile", "firstPerson")}
        self.parts = []
        for mesh in self.doc["meshes"]:
            for primitive in mesh["primitives"]:
                read = lambda name: glb.values(self.doc, self.blob, primitive["attributes"][name])  # noqa: E731, B023
                weights = np.zeros((len(read("POSITION")), len(self.joints)))
                for column in range(4):
                    np.add.at(weights, (np.arange(len(weights)), read("JOINTS_0")[:, column].astype(int)), read("WEIGHTS_0")[:, column])
                material = self.doc["materials"][primitive["material"]]
                self.parts.append({"name": material["name"], "at": read("POSITION").astype(float), "normal": read("NORMAL").astype(float),
                                   "uv": read("TEXCOORD_0").astype(float), "weights": weights, "value": self.value(material),
                                   "faces": glb.values(self.doc, self.blob, primitive["indices"]).reshape(-1, 3).astype(int)})

    def value(self, material):
        """How light the material's own texture is, 0 to 1."""
        texture = material.get("pbrMetallicRoughness", {}).get("baseColorTexture")
        if texture is None:
            return np.full((1, 1), .5)
        view = self.doc["bufferViews"][self.doc["images"][self.doc["textures"][texture["index"]]["source"]]["bufferView"]]
        start = view.get("byteOffset", 0)
        return np.asarray(Image.open(io.BytesIO(self.blob[start:start + view["byteLength"]])).convert("L"), dtype=float) / 255

    def share(self, part, names):
        """How much of each vertex follows the joints `names`, on either side."""
        return part["weights"][:, [i for i, j in enumerate(self.joints) if j[:-2] in names and j[-2:] in ("_l", "_r")]].sum(axis=1)

    def down(self, at, side, top, end):
        """How far down a bone each point lies, 0 at its top joint and 1 at its end."""
        a, b = self.at[f"{top}_{side}"], self.at[f"{end}_{side}"]
        return (at - a) @ (b - a) / (b - a).dot(b - a)

    def up_arm(self, at, side):
        """How far up the arm from the wrist each point lies (metres), below zero on the hand, and its direction round the arm."""
        wrist, elbow, shoulder, knuckle = (self.at[f"{n}_{side}"] for n in ("hand", "lowerarm", "upperarm", "middle_01"))
        fore, upper = np.linalg.norm(elbow - wrist), np.linalg.norm(shoulder - elbow)
        s = np.where((at - elbow) @ unit(shoulder - elbow) > 0, fore + (at - elbow) @ unit(shoulder - elbow), np.minimum((at - wrist) @ unit(elbow - wrist), fore))
        return np.where(s < 0, np.minimum(-((at - wrist) @ unit(knuckle - wrist)), 0), np.minimum(s, fore + upper))


class Skeleton:
    """What every set is fitted to: the joints of one of them, sized about the eye."""

    def __init__(self, body, scale):
        self.parent, self.turn, self.extras = body.parent, body.turn, body.extras
        self.at = {name: at * scale for name, at in body.at.items()}
        self.order = list(body.joints)

    def back(self, side):
        """Out of the back of a hand at rest, and toward its thumb."""
        wrist, index, middle, pinky = (self.at[f"{n}_{side}"] for n in ("hand", "index_01", "middle_01", "pinky_01"))
        along, across = unit(middle - wrist), index - pinky
        thumb = unit(across - along * across.dot(along))
        out = np.cross(along, thumb)
        return (-out if side == "l" else out), thumb

    def nodes(self, doc, builder):
        """The joints as nodes at rest, each on its own axes, and their skin."""
        doc["nodes"] = []
        for name in self.order:
            above = self.parent.get(name)
            base = self.turn[above].T if above else np.eye(3)
            doc["nodes"].append({"name": name, "translation": (base @ (self.at[name] - (self.at[above] if above else 0))).tolist(), "rotation": glb.quaternion_of(base @ self.turn[name]).tolist()})
        for name, above in self.parent.items():
            doc["nodes"][self.order.index(above)].setdefault("children", []).append(self.order.index(name))
        binds = np.tile(np.eye(4, dtype=np.float32), (len(self.order), 1, 1))
        binds[:, :3, :3] = [self.turn[name].T for name in self.order]
        binds[:, :3, 3] = [-self.turn[name].T @ self.at[name] for name in self.order]
        doc["skins"] = [{"joints": list(range(len(self.order))), "inverseBindMatrices": builder.add(binds.transpose(0, 2, 1).reshape(-1, 16), "MAT4")}]


# A set's mesh -----------------------------------------------------------------------------------------------------------

def cut(body, part, kind, covered):
    """The faces of `part` that a first-person view can need, its vertices bound to the limb alone. `covered` is how far up
    the arm from the wrist something else starts to hide the skin."""
    limb, top, end = (LEG, "thigh", "calf") if kind in ("legs", "boots") else (ARM, "upperarm", "lowerarm")
    left = part["at"][:, 0] > 0
    along = np.where(left, body.down(part["at"], "l", top, end), body.down(part["at"], "r", top, end))
    keep = (body.share(part, limb) > .5) & ((along > FROM[top]) | (body.share(part, UPPER if top == "upperarm" else (top,)) < .5))
    if kind == "skin":
        keep &= np.where(left, body.up_arm(part["at"], "l"), body.up_arm(part["at"], "r")) < covered + UNDER
    faces = part["faces"][keep[part["faces"]].all(axis=1)]
    used, faces = np.unique(faces, return_inverse=True)
    weights = part["weights"][used]
    weights[:, [i for i, j in enumerate(body.joints) if not (j[:-2] in limb and j[-2:] in ("_l", "_r"))]] = 0
    return {"kind": kind, "value": part["value"], "faces": faces.reshape(-1, 3), "weights": weights / weights.sum(axis=1, keepdims=True),
            "at": part["at"][used], "normal": part["normal"][used], "uv": part["uv"][used]}


def struck(origin, rays, corners):
    """Where each ray (from one point) leaves a mesh: how far, which face, and the shares of its corners."""
    a, e, f = corners[:, 0], corners[:, 1] - corners[:, 0], corners[:, 2] - corners[:, 0]
    p = np.cross(rays[:, None], f[None])
    det = (p * e).sum(-1)
    safe = np.where(np.abs(det) < 1e-12, 1, det)
    t = origin - a
    u = (p * t).sum(-1) / safe
    q = np.cross(t, e)
    v = (rays @ q.T) / safe
    far = (q * f).sum(-1) / safe
    hit = (np.abs(det) > 1e-12) & (u >= -1e-6) & (v >= -1e-6) & (u + v <= 1 + 1e-6) & (far > 0)
    far = np.where(hit, far, -1)
    face = far.argmax(1)
    row = np.arange(len(rays))
    return far[row, face], face, np.stack([1 - u[row, face] - v[row, face], u[row, face], v[row, face]], 1)


def grown(body, skin, sleeve, sleeves_kind, side):
    """
    A sleeve round one arm, its shape the body's own. `sleeve["profile"]` is pairs of (metres up the arm from the wrist,
    metres off the skin), which may step; its lower end is turned in as a hem.
    """
    wrist, elbow, shoulder, knuckle = (body.at[f"{n}_{side}"] for n in ("hand", "lowerarm", "upperarm", "middle_01"))
    fore = np.linalg.norm(elbow - wrist)
    profile = np.array(sleeve["profile"], float)
    rings = [profile[0]]
    for a, b in zip(profile, profile[1:]):
        n = max(1, int(np.ceil((b[0] - a[0]) / STEP)))
        rings += [a + (b - a) * (i + 1) / n for i in range(n)]
    rings = np.array(rings)
    near = (skin["at"][:, 0] > 0) == (side == "l")
    faces = skin["faces"][near[skin["faces"]].all(1) & (body.share(skin, ARM)[skin["faces"]] > .5).all(1)]
    corners = skin["at"][faces]
    palm = [i for i, j in enumerate(body.joints) if j[-2:] == f"_{side}" and j[:-2] in ARM and j[:-2] not in (*FORE, *UPPER)]
    hold = body.joints.index(f"lowerarm_twist_01_{side}")
    up = unit(np.cross(unit(elbow - wrist), (0, 0, 1)))
    radii, holds, centres, frames = [], [], [], []
    for s, _ in rings:
        way = unit(elbow - wrist) if s >= 0 else unit(wrist - knuckle)
        above = unit(shoulder - elbow)
        bent = np.clip((s - fore) / .05 * .5 + .5, 0, 1)
        centre = wrist + unit(elbow - wrist) * min(s, fore) + above * max(s - fore, 0) if s >= 0 else wrist + way * s
        axis = unit(way * (1 - bent) + above * bent) if s >= 0 else way
        x = unit(up - axis * up.dot(axis))
        y = np.cross(axis, x)
        turn = np.arange(SIDES) / SIDES * 2 * np.pi
        rays = np.cos(turn)[:, None] * x + np.sin(turn)[:, None] * y
        # The ring's own middle first, so that no side is thin because the bone runs near it.
        for _ in range(2):
            far, face, shares = struck(centre, rays, corners)
            centre = centre + (rays * far[:, None]).mean(0)
        if (far <= 0).any():
            raise SystemExit(f"a sleeve ring {s:.3f} m up the arm finds no skin on some side")
        weights = (shares[..., None] * skin["weights"][faces[face]]).sum(1)
        # Cloth hangs on the forearm: the hand bends inside it.
        weights[:, hold] += weights[:, palm].sum(1)
        weights[:, palm] = 0
        radii.append(far)
        holds.append(weights / weights.sum(1, keepdims=True))
        centres.append(centre)
        frames.append(rays)
    # Cloth is smoother than the muscle under it, along and round.
    radii = np.array(radii)
    smooth = (np.roll(radii, 1, 1) + 2 * radii + np.roll(radii, -1, 1)) / 4
    padded = np.concatenate([smooth[:1], smooth, smooth[-1:]])
    smooth = np.maximum((padded[:-2] + 2 * padded[1:-1] + padded[2:]) / 4, radii)
    wave = 0
    if sleeve.get("wrinkle"):
        at = np.array([[[np.cos(t) * .05, np.sin(t) * .05, s] for t in np.arange(SIDES) / SIDES * 2 * np.pi] for s, _ in rings])
        wave = (paint.lattice_noise(at.reshape(-1, 3) + 1, np.array([.05, .05, .03]), 3).reshape(len(rings), SIDES) - .3) * sleeve["wrinkle"] * np.clip((rings[:, :1] - profile[0, 0] - sleeve.get("plain", 0)) / .03, 0, 1)
    shells = [smooth[0] - .001, *(smooth + rings[:, 1:] + wave)]  # The hem, turned in to the skin.
    middles, rays, holds, ups = [centres[0], *centres], [frames[0], *frames], [holds[0], *holds], [rings[0, 0] - .004, *rings[:, 0]]
    points = np.array([m + r * d[:, None] for m, r, d in zip(middles, rays, shells)])
    wide = np.median(np.array(shells)) * 2 * np.pi
    at, uv, weights, along = [], [], [], []
    for i in range(len(points)):
        for j in range(SIDES + 1):
            at.append(points[i, j % SIDES])
            uv.append((j / SIDES * wide, ups[i]))
            weights.append(holds[i][j % SIDES])
            along.append((ups[i], j / SIDES * 360))
    quads = [(i * (SIDES + 1) + j, i * (SIDES + 1) + j + 1, (i + 1) * (SIDES + 1) + j + 1, (i + 1) * (SIDES + 1) + j) for i in range(len(points) - 1) for j in range(SIDES)]
    faces = np.array([t for a, b, c, d in quads for t in ((a, b, c), (a, c, d))])
    at, along = np.array(at), np.array(along)
    normal = np.zeros_like(at)
    flat = np.cross(at[faces[:, 1]] - at[faces[:, 0]], at[faces[:, 2]] - at[faces[:, 0]])
    outward = (flat * (at[faces].mean(1) - np.array(middles)[faces[:, 0] // (SIDES + 1)])).sum() > 0
    if not outward:
        faces, flat = faces[:, ::-1], -flat
    for k in range(3):
        np.add.at(normal, faces[:, k], flat)
    seam = np.arange(len(points)) * (SIDES + 1)
    normal[seam] = normal[seam + SIDES] = normal[seam] + normal[seam + SIDES]
    return {"kind": sleeves_kind, "value": np.full((1, 1), .5), "faces": faces, "weights": np.array(weights), "at": at, "normal": unit(normal), "uv": np.array(uv), "ring": along}


def pieces_of(body, chosen):
    """Every part the set paints, and the sleeves it grows."""
    painted, sleeves = chosen["paint"], chosen.get("sleeves", {})
    kinds = [next((kind for start, kind in KIND_OF if part["name"].startswith(start)), "") for part in body.parts]
    covered = [s["profile"][0][0] for s in sleeves.values()]
    for part, kind in zip(body.parts, kinds):
        if kind == "garment" and "garment" in painted:
            arm = (body.share(part, (*FORE, *PALM)) > .5) & (part["at"][:, 0] > 0)
            covered.append(np.quantile(body.up_arm(part["at"][arm], "l"), .02))
    pieces = [cut(body, part, kind, min(covered, default=9)) for part, kind in zip(body.parts, kinds) if kind in painted]
    skin = next(part for part, kind in zip(body.parts, kinds) if kind == "skin")
    for name, sleeve in sleeves.items():
        pieces += [grown(body, skin, sleeve, name, side) for side in "lr"]
    glove = chosen.get("glove")
    for piece in pieces:
        if piece["kind"] == "skin" and glove:
            left = piece["at"][:, 0] > 0
            up = np.where(left, body.up_arm(piece["at"], "l"), body.up_arm(piece["at"], "r"))
            worn = (*PALM, *FORE, *(f"{f}_0{i}" for f in FINGERS for i in ((1,) if glove.get("fingers") == "cut" else (1, 2, 3))))
            piece["glove"] = body.share(piece, worn) * (up < glove.get("to", 9))
            # How far up the arm, and how far round it at the wrist, for its bands.
            piece["ring"] = np.stack([up, around(body, piece["at"])], axis=1)
            piece["at"] = piece["at"] + piece["normal"] * (glove.get("lift", 0) * (piece["glove"] > .5))[:, None]
    return [p for p in pieces if len(p["faces"])]


def around(body, at):
    """How far round its forearm each point lies, in degrees."""
    out = np.zeros(len(at))
    for side, here in (("l", at[:, 0] > 0), ("r", at[:, 0] <= 0)):
        wrist, elbow = body.at[f"hand_{side}"], body.at[f"lowerarm_{side}"]
        x = unit(np.cross(elbow - wrist, (0, 0, 1)))
        off = at[here] - wrist
        out[here] = np.degrees(np.arctan2(off @ np.cross(unit(elbow - wrist), x), off @ x))
    return out


def banded(bands, up, along):
    """Which texels each band covers, by metres up the limb and round it: (texels, the band's material)."""
    for band in bands:
        on = (up >= band["from"]) & (up < band["to"])
        if band.get("dash"):
            on &= along % (band["dash"] * 2) < band["dash"]
        yield on, band["paint"]


def charts(piece):
    """Each face's texture island, by the vertices the faces share."""
    label = np.arange(len(piece["at"]))
    while True:
        low = label[piece["faces"]].min(axis=1)
        new = label.copy()
        np.minimum.at(new, piece["faces"].ravel(), np.repeat(low, 3))
        new = new[new]
        if (new == label).all():
            return label[piece["faces"][:, 0]]
        label = new


def atlas(pieces, side):
    """
    Lays every island on one square sheet at one size of texel, tallest first in rows; returns the texel in metres. An
    island keeps the shape its own texture gave it.
    """
    islands = []
    for piece in pieces:
        piece["sheet"] = np.zeros((len(piece["faces"]), 3, 2))
        height = piece["value"].shape
        for chart in np.unique(marks := charts(piece)):
            faces = np.flatnonzero(marks == chart)
            uv = piece["uv"][piece["faces"][faces]] * (height[1], height[0]) / max(height)
            corner = piece["fitted"][piece["faces"][faces]]
            real = np.linalg.norm(np.cross(corner[:, 1] - corner[:, 0], corner[:, 2] - corner[:, 0]), axis=1).sum()
            e, f = uv[:, 1] - uv[:, 0], uv[:, 2] - uv[:, 0]
            flat = np.abs(e[:, 0] * f[:, 1] - e[:, 1] * f[:, 0]).sum()
            uv = (uv - uv.min(axis=(0, 1))) * np.sqrt(real / max(flat, 1e-12)) / COARSER.get(piece["kind"], 1)
            if (size := uv.max(axis=(0, 1)))[0] > size[1]:
                uv = uv[..., ::-1]
            islands.append((piece, faces, uv, uv.max(axis=(0, 1))))
    islands.sort(key=lambda island: -island[3][1])

    def packed(texel):
        x = y = row = 0
        places = []
        for *_, size in islands:
            wide, high = np.ceil(size / texel).astype(int) + 3
            if x + wide > side:
                x, y, row = 0, y + row, 0
            if wide > side or y + high > side:
                return None
            places.append((x + 1.5, y + 1.5))
            x, row = x + wide, max(row, high)
        return places

    small, large = 2e-4, 4e-2
    for _ in range(24):
        middle = (small + large) / 2
        small, large = (small, middle) if packed(middle) else (middle, large)
    for (piece, faces, uv, _), place in zip(islands, packed(large)):
        piece["sheet"][faces] = uv / large + place
    return large


def sampled(image, uv):
    high, wide = image.shape
    return image[(np.floor(uv[:, 1] * high) % high).astype(int), (np.floor(uv[:, 0] * wide) % wide).astype(int)]


def painted_sheet(pieces, chosen, materials, side, light_of):
    """The sheet's paint: every texel's material, light and detail, drawn face by face."""
    kinds = np.full((side, side), "", dtype=object)
    light, detail, along = np.zeros((side, side)), np.zeros((side, side)), np.zeros((side, side, 3))
    for piece in pieces:
        lit = (unit(piece["normal"]) * light_of(piece)).sum(axis=1)
        sleeve = chosen.get("sleeves", {}).get(piece["kind"])
        for face, corners in zip(piece["faces"], piece["sheet"]):
            low, high = np.floor(corners.min(axis=0)).astype(int) - 1, np.ceil(corners.max(axis=0)).astype(int) + 1
            xs, ys = np.meshgrid(np.arange(max(low[0], 0), min(high[0], side)), np.arange(max(low[1], 0), min(high[1], side)))
            a, b, c = corners
            area = (b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1])
            if abs(area) < 1e-9:
                continue
            px, py = xs + .5, ys + .5
            wb = ((px - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (py - a[1])) / area
            wc = ((b[0] - a[0]) * (py - a[1]) - (px - a[0]) * (b[1] - a[1])) / area
            slack = .6 / np.sqrt(abs(area))
            here = (wb >= -slack) & (wc >= -slack) & (1 - wb - wc >= -slack)
            shares = np.clip(np.stack([1 - wb[here] - wc[here], wb[here], wc[here]], axis=1), 0, 1)
            shares /= shares.sum(axis=1, keepdims=True)
            rows, columns = ys[here], xs[here]
            light[rows, columns] = shares @ lit[face]
            detail[rows, columns] = sampled(piece["value"], shares @ piece["uv"][face])
            along[rows, columns] = shares @ piece["along"][face]
            kinds[rows, columns] = sleeve["paint"] if sleeve else chosen["paint"][piece["kind"]]
            if piece.get("glove") is not None:
                gloved = shares @ piece["glove"][face] > .5
                kinds[rows[gloved], columns[gloved]] = chosen["glove"]["paint"]
                if bands := chosen["glove"].get("bands"):
                    ring = piece["ring"][face].copy()
                    ring[:, 1] += np.round((ring[0, 1] - ring[:, 1]) / 360) * 360  # A face over the seam, unrolled.
                    up, turn = (shares @ ring).T
                    for on, material in banded(bands, up, turn / 360 * WRIST_ROUND):
                        kinds[rows[on & gloved], columns[on & gloved]] = material
            if sleeve:
                up, turn = (shares @ piece["ring"][face]).T
                for on, material in banded(sleeve.get("bands", []), up, turn / 360 * np.ptp(piece["uv"][:, 0])):
                    kinds[rows[on], columns[on]] = material
                for spot in sleeve.get("spots", []):
                    off = np.abs((turn - spot["round"] + 180) % 360 - 180) / 360 * np.ptp(piece["uv"][:, 0])
                    on = np.hypot(off, up - spot["at"]) < spot["radius"]
                    kinds[rows[on], columns[on]] = spot["paint"]
    return paint.paint(materials, kinds.astype(str), light, detail, along)


def fitted(body, piece, skeleton, scale):
    """The piece's vertices with each of its joints moved, unturned, onto the shared skeleton's."""
    at = np.zeros_like(piece["at"])
    for i, joint in enumerate(body.joints):
        weight = piece["weights"][:, i:i + 1]
        if weight.any():
            at += weight * ((piece["at"] - body.at[joint]) * scale + skeleton.at[joint])
    return at


def down_limb(piece, skeleton):
    """Each vertex in a frame along its own limb (metres, the last axis down it), which the cloth folds across."""
    out = np.zeros_like(piece["at"])
    for sign, side in ((1, "l"), (-1, "r")):
        a, b = (skeleton.at[f"{n}_{side}"] for n in (("thigh", "foot") if piece["kind"] in ("legs", "boots") else ("lowerarm", "hand")))
        down = unit(b - a)
        across = unit(np.cross(down, (0, 0, 1)))
        here = piece["fitted"][:, 0] * sign > 0
        out[here] = (piece["fitted"][here] - a) @ np.stack([across * sign, np.cross(down, across), down], axis=1)
    return out + 1  # Clear of zero, where the noise would mirror.


def png(image):
    out = io.BytesIO()
    Image.fromarray((np.clip(image, 0, 1) * 255).round().astype(np.uint8)).save(out, "PNG", optimize=True)
    return out.getvalue()


def split(pieces, body, skeleton, side):
    """The pieces as one mesh, a vertex cut wherever its islands on the sheet part."""
    joined = {"at": [], "normal": [], "uv": [], "weights": [], "faces": []}
    base = 0
    order = [body.joints.index(name) if name in body.joints else None for name in skeleton.order]
    for piece in pieces:
        corners = np.concatenate([piece["faces"].reshape(-1, 1), np.round(piece["sheet"].reshape(-1, 2) * 64)], axis=1)
        _, first, back = np.unique(corners, axis=0, return_index=True, return_inverse=True)
        source = piece["faces"].ravel()[first]
        joined["at"].append(piece["fitted"][source])
        joined["normal"].append(piece["normal"][source])
        joined["weights"].append(np.stack([piece["weights"][source, i] if i is not None else np.zeros(len(source)) for i in order], axis=1))
        joined["uv"].append(piece["sheet"].reshape(-1, 2)[first] / side)
        joined["faces"].append(back.reshape(-1, 3) + base)
        base += len(first)
    return {key: np.concatenate(rows) for key, rows in joined.items()}


def write_arms(out, skeleton, mesh, image, maps, name):
    """One GLB: the skeleton with `mesh` on it, painted with `image`."""
    extras = {**skeleton.extras, "firstPersonArms": name}
    doc, builder = {"asset": {"version": "2.0", "generator": "asset-studio motion arms", "extras": extras}, "scene": 0}, glb.Builder()
    skeleton.nodes(doc, builder)
    top = np.argsort(-mesh["weights"], axis=1)[:, :4]
    weights = np.take_along_axis(mesh["weights"], top, axis=1)
    weights = (weights / weights.sum(axis=1, keepdims=True)).astype(np.float32)
    attributes = {"POSITION": builder.add(mesh["at"].astype(np.float32), "VEC3", bounds=True), "NORMAL": builder.add(unit(mesh["normal"]).astype(np.float32), "VEC3"),
                  "TEXCOORD_0": builder.add(mesh["uv"].astype(np.float32), "VEC2"), "JOINTS_0": builder.add(top.astype(np.uint16), "VEC4"),
                  "WEIGHTS_0": builder.add(weights, "VEC4")}
    doc["meshes"] = [{"name": name, "primitives": [{"attributes": attributes, "indices": builder.add(mesh["faces"].astype(np.uint32).ravel(), "SCALAR"), "material": 0}]}]
    doc["nodes"].append({"name": name, "mesh": 0, "skin": 0})
    # The Engine reads a model's own surface from its two numbers and not from a map, and would draw a map's 1 as solid
    # metal. So only arms with metal on them carry the map, which their game hands over as an OrmMap.
    rough, metal = maps[..., 1:].mean(axis=(0, 1)).tolist()
    sheets, surface = [(name, image)], {"metallicFactor": 0, "roughnessFactor": round(rough, 2)}
    if metal:
        sheets.append((f"{name}-orm", maps))
        surface = {"metallicRoughnessTexture": {"index": 1}, "metallicFactor": 1, "roughnessFactor": 1}
    doc["images"] = [{"name": n, "mimeType": "image/png", "bufferView": builder.view(png(i))} for n, i in sheets]
    doc["samplers"] = [{"magFilter": 9728, "minFilter": 9728}]
    doc["textures"] = [{"sampler": 0, "source": i} for i in range(len(sheets))]
    doc["materials"] = [{"name": name, "doubleSided": True, "pbrMetallicRoughness": {"baseColorTexture": {"index": 0}, **surface}}]
    if metal:
        doc["materials"][0]["occlusionTexture"] = {"index": 1}
    doc["scenes"] = [{"nodes": [skeleton.order.index(n) for n in skeleton.order if n not in skeleton.parent] + [len(doc["nodes"]) - 1]}]
    doc["bufferViews"], doc["accessors"] = builder.views, builder.accessors
    glb.write(out, doc, builder.blob)


def build(recipe_path, bodies, out, name):
    recipe = json.loads(recipe_path.read_text())
    chosen, scale, side = recipe["sets"][name], recipe.get("scale", 1), recipe.get("sheet", 512)
    skeleton = Skeleton(Body(bodies / f"{recipe['skeleton']}.glb"), scale)
    body = Body(bodies / f"{name}.glb")
    pieces = pieces_of(body, chosen)
    for piece in pieces:
        piece["fitted"] = fitted(body, piece, skeleton, scale)
        piece["along"] = down_limb(piece, skeleton)
    texel = atlas(pieces, side)
    lights = {k: unit(back + thumb * .35) for k in "lr" for back, thumb in [skeleton.back(k)]}

    def light_of(piece):
        if piece["kind"] in ("legs", "boots"):
            return np.tile(unit(np.array((0, .6, .8))), (len(piece["at"]), 1))
        return np.where(piece["at"][:, :1] > 0, lights["l"], lights["r"])

    image, maps = painted_sheet(pieces, chosen, recipe["materials"], side, light_of)
    mesh = split(pieces, body, skeleton, side)
    write_arms(out / f"{name}.glb", skeleton, mesh, image, maps, name)
    return {"set": name, "out": str(out / f"{name}.glb"), "triangles": len(mesh["faces"]), "texelMm": round(texel * 1000, 2), "sheet": side}


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("recipe", type=Path)
    parser.add_argument("bodies", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--set", action="append", dest="sets")
    args = parser.parse_args()
    sets = args.sets or list(json.loads(args.recipe.read_text())["sets"])
    with ProcessPoolExecutor(min(5, len(sets))) as pool:
        print(json.dumps({"ok": True, "sets": list(pool.map(build, *([x] * len(sets) for x in (args.recipe, args.bodies, args.out)), sets))}))


if __name__ == "__main__":
    main()
