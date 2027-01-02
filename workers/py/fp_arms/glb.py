"""Binary glTF read and written with numpy alone."""
import json
import struct

import numpy as np

KINDS = {5120: np.int8, 5121: np.uint8, 5122: np.int16, 5123: np.uint16, 5125: np.uint32, 5126: np.float32}
WIDTHS = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4, "MAT4": 16}


def read(path):
    data = open(path, "rb").read()
    size = struct.unpack_from("<I", data, 12)[0]
    return json.loads(data[20:20 + size]), data[28 + size:]


def write(path, doc, blob):
    blob = bytes(blob) + b"\0" * (-len(blob) % 4)
    doc["buffers"] = [{"byteLength": len(blob)}]
    text = json.dumps(doc, separators=(",", ":")).encode()
    text += b" " * (-len(text) % 4)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"glTF" + struct.pack("<II", 2, 28 + len(text) + len(blob)) + struct.pack("<I", len(text)) + b"JSON" + text
                     + struct.pack("<I", len(blob)) + b"BIN\0" + blob)


def values(doc, blob, index):
    """Accessor `index` as rows; whole numbers marked normalized come back as 0 to 1."""
    accessor = doc["accessors"][index]
    view = doc["bufferViews"][accessor["bufferView"]]
    kind, width, count = KINDS[accessor["componentType"]], WIDTHS[accessor["type"]], accessor["count"]
    start = view.get("byteOffset", 0) + accessor.get("byteOffset", 0)
    size = np.dtype(kind).itemsize
    stride = view.get("byteStride", size * width)
    raw = np.frombuffer(blob, np.uint8, stride * (count - 1) + size * width, start)
    rows = np.lib.stride_tricks.as_strided(raw, (count, size * width), (stride, 1)).copy()
    found = rows.view(kind).reshape(count, width)
    return found / np.iinfo(kind).max if accessor.get("normalized") else found


class Builder:
    """Gathers accessors into one buffer."""

    def __init__(self):
        self.blob, self.views, self.accessors = bytearray(), [], []

    def view(self, data):
        self.blob += b"\0" * (-len(self.blob) % 4)
        self.views.append({"buffer": 0, "byteOffset": len(self.blob), "byteLength": len(data)})
        self.blob += data
        return len(self.views) - 1

    def add(self, array, kind, bounds=False):
        array = np.ascontiguousarray(array)
        accessor = {"bufferView": self.view(array.tobytes()), "count": len(array), "type": kind,
                    "componentType": next(code for code, dtype in KINDS.items() if dtype == array.dtype.type)}
        if bounds:
            rows = array.reshape(len(array), -1)
            accessor |= {"min": rows.min(axis=0).tolist(), "max": rows.max(axis=0).tolist()}
        self.accessors.append(accessor)
        return len(self.accessors) - 1


def turn_of(q):
    """Quaternions (..., x y z w) as rotation matrices."""
    x, y, z, w = np.moveaxis(np.asarray(q, dtype=np.float64), -1, 0)
    return np.stack([np.stack([1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)], -1),
                     np.stack([2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)], -1),
                     np.stack([2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)], -1)], -2)


def quaternion_of(m):
    """One rotation matrix as x, y, z, w."""
    k = np.array([[m[0, 0] - m[1, 1] - m[2, 2], 0, 0, 0], [m[0, 1] + m[1, 0], m[1, 1] - m[0, 0] - m[2, 2], 0, 0],
                  [m[0, 2] + m[2, 0], m[1, 2] + m[2, 1], m[2, 2] - m[0, 0] - m[1, 1], 0],
                  [m[2, 1] - m[1, 2], m[0, 2] - m[2, 0], m[1, 0] - m[0, 1], m[0, 0] + m[1, 1] + m[2, 2]]])
    q = np.linalg.eigh(k / 3)[1][:, -1]
    return q if q[3] >= 0 else -q


def rest_turns(doc, blob):
    """Each joint's turn in the bind pose, by node."""
    found = {}
    for skin in doc.get("skins", []):
        binds = values(doc, blob, skin["inverseBindMatrices"]).reshape(-1, 4, 4).transpose(0, 2, 1).astype(np.float64)
        for joint, m in zip(skin["joints"], binds):
            turn = m[:3, :3].T
            found[joint] = turn / np.linalg.norm(turn, axis=0)
    return found
