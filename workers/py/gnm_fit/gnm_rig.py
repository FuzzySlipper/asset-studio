"""Fit the Parahuman rig to GNM skin without assuming MPFB vertex correspondence."""
from __future__ import annotations

import json
import struct
import zlib
from pathlib import Path

import numpy as np
from scipy.sparse import coo_matrix, diags
from scipy.spatial import cKDTree
from scipy.spatial.transform import Rotation


def _aim(src: np.ndarray, dst: np.ndarray) -> np.ndarray:
    axis = np.cross(src, dst)
    length = np.linalg.norm(axis)
    angle = np.arctan2(length, src @ dst)
    return Rotation.from_rotvec(axis * (angle / max(length, 1e-10))).as_matrix()


class ParahumanRig:
    """Use the actual Parahuman rest hierarchy, axes and rule set as the donor."""

    def __init__(self, path: Path):
        packed = path.read_bytes()
        header_size = struct.unpack_from("<I", packed, 8)[0]
        header = json.loads(packed[16:16 + header_size])
        raw = zlib.decompress(packed[16 + header_size:])
        meta = header["meta"]

        def array(key: str, dtype: str, columns: int) -> np.ndarray:
            chunk = header["chunks"][key]
            start = chunk["offset"]
            return np.frombuffer(raw[start:start + chunk["length"]], dtype).reshape(-1, columns)

        self.rules = meta["rules"]
        self.bones = meta["bones"]
        self.index = {b["name"]: i for i, b in enumerate(self.bones)}
        self.points = array("points", "<f4", 3)
        idx = array("idx", "u1", meta["k"])
        weights = array("w", "<u2", meta["k"]) / 65535.0
        # Append the same two chest pivots and masks as fitMpfbSkeleton.
        donor = np.zeros((len(idx), len(self.bones) + 2), dtype=np.float32)
        np.add.at(donor, (np.arange(len(idx))[:, None], idx), weights)
        spine = self.index["spine_03"]
        for side in ("l", "r"):
            name = "breast_" + side
            self.index[name] = len(self.bones)
            mask = np.array(meta["breast" + side.upper()])
            rows = mask[:, 0].astype(int)
            share = 0.72 * mask[:, 1]
            donor[rows] *= 1 - share[:, None]
            donor[rows, self.index[name]] = share
            mat = self.bones[spine]["world"].copy()
            mat[12:15] = np.average(self.points[rows], axis=0, weights=share).tolist()
            self.bones.append(dict(name=name, kind="breast", parent=spine, world=mat))
        self.donor = donor
        mats = np.asarray([b["world"] for b in self.bones]).reshape(-1, 4, 4).transpose(0, 2, 1)
        # Source matrices have centimetre scale. Only the rotation belongs in
        # the unit-scale skin bind matrices. Preserve the original bone rolls.
        self.rest = mats[:, :3, 3].copy()
        mats[:, :3, :3] = Rotation.from_matrix(mats[:, :3, :3] * 100).as_matrix()
        for b, mat in zip(self.bones, mats):
            b["world"] = mat.T.ravel().tolist()

    def bind(self, vertices: np.ndarray, joints: dict[str, np.ndarray],
             weights: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        """Match arm bend and palm orientation, retaining the fitted segment lengths."""
        pos = self.rest.copy()
        for name, i in self.index.items():
            if name in joints:
                pos[i] = joints[name]
        result = vertices.copy()
        for side in ("l", "r"):
            suffix = "_" + side
            shoulder, elbow, hand = [self.index[n + suffix] for n in ("upperarm", "lowerarm", "hand")]
            for parent, child in ((shoulder, elbow), (elbow, hand)):
                anchor = joints[self.bones[parent]["name"]]
                axis = joints[self.bones[child]["name"]] - anchor
                rot = _aim(axis, self.rest[child] - self.rest[parent])
                pos[child] = pos[parent] + rot @ axis
                moved = (vertices - anchor) @ rot.T + pos[parent]
                result += (moved - vertices) * weights[:, parent, None]

            # Move each hand as a rigid unit. Reorienting the fingers
            # independently changes their spacing and distorts the webbing.
            fingers = [i for n, i in self.index.items() if n.endswith(suffix)
                       and n.split("_")[0] in {"thumb", "index", "middle", "ring", "pinky"}]
            knuckles = [i for i in fingers if self.bones[i]["parent"] == hand]
            wrist = joints["hand" + suffix]
            rot = Rotation.align_vectors(self.rest[knuckles] - self.rest[hand], pos[knuckles] - wrist)[0].as_matrix()
            pos[fingers] = (pos[fingers] - wrist) @ rot.T + pos[hand]
            moved = (vertices - wrist) @ rot.T + pos[hand]
            result += (moved - vertices) * weights[:, [hand, *fingers]].sum(axis=1, keepdims=True)

        scale = np.ptp(vertices[:, 1]) / np.ptp(self.points[:, 1])
        for i, bone in enumerate(self.bones):
            parent = bone["parent"]
            if bone["kind"] == "twist":
                distal = next(j for j, b in enumerate(self.bones) if b["parent"] == parent and b["kind"] == "main")
                axis = self.rest[distal] - self.rest[parent]
                t = (self.rest[i] - self.rest[parent]) @ axis / (axis @ axis)
                pos[i] = pos[parent] + t * (pos[distal] - pos[parent])
            elif bone["kind"] in ("helper", "breast"):
                pos[i] = pos[parent] + scale * (self.rest[i] - self.rest[parent])
        return result, pos.astype(np.float32)

    def transfer(self, vertices: np.ndarray, positions: np.ndarray, weights: np.ndarray,
                 faces: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        """Subdivide each GNM influence among the corresponding Parahuman bones.

        The donor supplies conditional weights within an anatomical chain.
        A sleeve near the ribs therefore cannot steal torso or breast weights.
        """
        scale = np.ptp(vertices[:, 1]) / np.ptp(self.points[:, 1])
        donor_points = self.points * scale + self.donor @ (positions - self.rest * scale)
        result = weights.copy()
        for parent in range(len(self.bones)):
            if not weights[:, parent].any():
                continue
            group = [parent]
            if parent == self.index["spine_03"]:
                group.append(self.index["spine_04"])  # native GNM has three spine segments
            group += [i for i, b in enumerate(self.bones)
                      if b["parent"] in group and b["kind"] in ("twist", "helper", "breast")]
            if len(group) == 1:
                continue
            shares = self.donor[:, group]
            donors = shares.sum(1) > 0.06
            rows = np.flatnonzero(weights[:, parent] > 0)
            distance, idx = cKDTree(donor_points[donors]).query(vertices[rows], k=8)
            local = (shares[donors][idx] / (distance[:, :, None] + 0.003) ** 2).sum(1)
            local /= local.sum(1, keepdims=True)
            # Far from any matching patch, retain the native parent influence.
            amount = np.clip((0.080 - distance[:, :1]) / 0.045, 0.0, 1.0)
            local *= amount
            local[:, 0] += 1 - amount[:, 0]
            result[np.ix_(rows, group)] = local * weights[rows, parent, None]

        # Distribute motion across the skin around the joints. The armpits
        # have much shorter edges than the chest: give them more diffusion
        # steps per metre, rather than smoothing the whole body equally.
        a, b, c = faces.T
        i, j = np.r_[a, b, c], np.r_[b, c, a]
        length = np.linalg.norm(vertices[i] - vertices[j], axis=1)
        graph = coo_matrix((1 / np.maximum(length, 0.002) ** 2, (i, j)),
                           shape=(len(vertices),) * 2).tocsr()
        degree = graph.sum(axis=1).A1
        graph = diags(1 / np.maximum(1, degree)) @ graph
        influence = np.zeros(len(vertices))
        for suffix in ("_l", "_r"):
            for bone, radius in (("upperarm", 0.18), ("lowerarm", 0.14), ("thigh", 0.22)):
                center = positions[self.index[bone + suffix]]
                distance = np.linalg.norm(vertices - center, axis=1)
                influence = np.maximum(influence, 1 - (distance / radius) ** 4)
        # Keep the face and fingers untouched even on short or heavy builds.
        influence[weights[:, self.index["head"]] > 0] = 0
        steps = 100
        rate = np.minimum(0.8, influence * degree * 0.038**2 / (3 * steps))
        rows = np.flatnonzero(rate)
        local = graph[rows]
        for _ in range(steps):
            result[rows] += rate[rows, None] * (local @ result - result[rows])

        idx = np.argsort(-result, axis=1)[:, :8]
        top = np.take_along_axis(result, idx, axis=1)
        top /= top.sum(1, keepdims=True)
        return idx.astype("<u2"), top.astype("<f4")
