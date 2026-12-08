"""Swap base-colour images in a GLB by material name, keeping every other byte.

  python3 tools/texture-edit/glb_images.py IN.glb OUT.glb "Material name=new.png" ... [--nearest] [--matte]

The original BIN chunk is kept as a prefix; new PNG bytes are appended as new
buffer views and only the named materials' image bindings change. Meshes, UVs,
skins, clips and the other maps are untouched. If two materials share one
image, the swap applies to that image for both. `--nearest` gives the swapped
textures their own nearest-filter sampler (no mipmaps) for hard texel edges.
`--matte` makes every material matte and opaque: metallic 0, roughness 0.8, no metallic-roughness or
specular texture, alphaMode OPAQUE. A missing metallicFactor means 1.0 in glTF, so a Tripo retopo
material that only names a base colour otherwise renders fully metallic (dark) in engines.
Prints a JSON report including whether the original binary prefix survived.
Generalises the single-material colour adoption in legacy/experiments/retro-vase/materials.py.
"""
import json
import struct
import sys
from pathlib import Path


def read_glb(path):
    data = Path(path).read_bytes()
    length = struct.unpack_from("<I", data, 12)[0]
    gltf = json.loads(data[20:20 + length])
    offset = 20 + length
    blen = struct.unpack_from("<I", data, offset)[0]
    return gltf, bytearray(data[offset + 8:offset + 8 + blen])


def write_glb(path, gltf, binary):
    js = json.dumps(gltf, separators=(",", ":")).encode()
    js += b" " * (-len(js) % 4)
    binary = bytes(binary) + b"\0" * (-len(binary) % 4)
    gltf["buffers"][0]["byteLength"] = len(binary)
    js = json.dumps(gltf, separators=(",", ":")).encode()
    js += b" " * (-len(js) % 4)
    total = 12 + 8 + len(js) + 8 + len(binary)
    Path(path).write_bytes(b"glTF" + struct.pack("<II", 2, total)
                           + struct.pack("<I", len(js)) + b"JSON" + js
                           + struct.pack("<I", len(binary)) + b"BIN\0" + binary)


def main(argv):
    nearest, matte = "--nearest" in argv, "--matte" in argv
    argv = [a for a in argv if a not in ("--nearest", "--matte")]
    src, dst, swaps = argv[0], argv[1], dict(a.split("=", 1) for a in argv[2:])
    gltf, binary = read_glb(src)
    original = bytes(binary)
    by_name = {m.get("name"): m for m in gltf["materials"]}
    missing = sorted(set(swaps) - set(by_name))
    if missing:
        raise SystemExit(f"materials not found: {missing}; have {sorted(map(str, by_name))}")
    sampler = None
    if nearest:
        sampler = len(gltf.setdefault("samplers", []))
        gltf["samplers"].append({"magFilter": 9728, "minFilter": 9728, "wrapS": 33071, "wrapT": 33071})
    report = []
    seen = {}
    for name, png in swaps.items():
        info = by_name[name].get("pbrMetallicRoughness", {}).get("baseColorTexture")
        if info is None:
            raise SystemExit(f"material {name!r} has no baseColorTexture to replace")
        texture = gltf["textures"][info["index"]]
        if "source" not in texture:
            raise SystemExit(f"material {name!r} uses an extension-only texture source; not supported")
        if texture["source"] in seen and seen[texture["source"]][1] != png:
            raise SystemExit(f"materials {seen[texture['source']][0]!r} and {name!r} share image "
                             f"{texture['source']} but were given different PNGs")
        seen[texture["source"]] = (name, png)
        payload = Path(png).read_bytes()
        binary.extend(b"\0" * (-len(binary) % 4))
        gltf["bufferViews"].append({"buffer": 0, "byteOffset": len(binary), "byteLength": len(payload)})
        binary.extend(payload)
        image = gltf["images"][texture["source"]]
        gltf["images"][texture["source"]] = {k: v for k, v in image.items() if k == "name"} | {
            "bufferView": len(gltf["bufferViews"]) - 1, "mimeType": "image/png"}
        if sampler is not None:
            gltf["textures"].append({"sampler": sampler, "source": texture["source"]})
            info["index"] = len(gltf["textures"]) - 1
        report.append({"material": name, "image": texture["source"], "png": str(png), "bytes": len(payload)})
    if matte:
        for m in gltf["materials"]:
            pbr = m.setdefault("pbrMetallicRoughness", {})
            pbr.pop("metallicRoughnessTexture", None)
            pbr["metallicFactor"], pbr["roughnessFactor"] = 0.0, 0.8
            m.get("extensions", {}).pop("KHR_materials_specular", None)
            if not m.get("extensions"):
                m.pop("extensions", None)
            m["alphaMode"] = "OPAQUE"
            m.pop("alphaCutoff", None)
    write_glb(dst, gltf, binary)
    print(json.dumps({"source": str(src), "output": str(dst), "swaps": report,
                      "original_binary_prefix_unchanged": bytes(binary[:len(original)]) == original}, indent=2))


if __name__ == "__main__":
    main(sys.argv[1:])
