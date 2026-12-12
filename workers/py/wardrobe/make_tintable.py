#!/usr/bin/env python3
"""Convert sculpted wardrobe hair/beard GLB pieces into neutral-silver tintable variants.

Desaturates each piece's embedded baseColorTexture to a clean neutral-silver luminance
curve ([0.26..0.98]) so multiplying by ANY runtime `style.hairColor` (muted browns,
blonde, auburn, iron-grey, black, silver) preserves all sculpted strand shading,
pixel-art texture crunch, and specular highlights cleanly.
"""
from __future__ import annotations

import argparse
import io
import json
import struct
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
from PIL import Image


def read_glb(path: Path) -> tuple[dict, bytes]:
    raw = path.read_bytes()
    magic, ver, _ = struct.unpack_from("<4sII", raw, 0)
    if magic != b"glTF" or ver != 2:
        raise ValueError(f"Not a GLB 2.0 file: {path}")
    off = 12
    jlen, jtype = struct.unpack_from("<I4s", raw, off)
    off += 8
    doc = json.loads(raw[off : off + jlen].decode("utf-8"))
    off += jlen
    bin_bytes = b""
    if off + 8 <= len(raw):
        blen, btype = struct.unpack_from("<I4s", raw, off)
        if btype == b"BIN\x00":
            bin_bytes = raw[off + 8 : off + 8 + blen]
    return doc, bin_bytes


def write_glb(path: Path, doc: dict, bin_bytes: bytes) -> None:
    bin_buf = bytearray(bin_bytes)
    while len(bin_buf) % 4:
        bin_buf.append(0)
    if doc.get("buffers"):
        doc["buffers"][0]["byteLength"] = len(bin_buf)
    jbytes = json.dumps(doc, separators=(",", ":")).encode("utf-8")
    while len(jbytes) % 4:
        jbytes += b" "
    total = 12 + 8 + len(jbytes) + 8 + len(bin_buf)
    path.write_bytes(
        struct.pack("<4sII", b"glTF", 2, total)
        + struct.pack("<I4s", len(jbytes), b"JSON")
        + jbytes
        + struct.pack("<I4s", len(bin_buf), b"BIN\x00")
        + bytes(bin_buf)
    )


def neutralize_to_silver(img_bytes: bytes) -> tuple[bytes, str]:
    """Normalize hair texture to a crisp neutral-silver grayscale ramp ([0.26..0.98])
    so multiplicative tinting reproduces target hair colors accurately without muddiness."""
    im = Image.open(io.BytesIO(img_bytes)).convert("RGBA")
    arr = np.asarray(im, dtype=np.float32) / 255.0
    rgb = arr[..., :3]
    alpha = arr[..., 3]
    # Perceptual luminance preserving strand highlights and shadow creases
    luma = 0.299 * rgb[..., 0] + 0.587 * rgb[..., 1] + 0.114 * rgb[..., 2]
    mask = alpha > 0.1
    # Also exclude near-zero black UV gutter pixels when measuring dynamic range
    fg = mask & (luma > 0.02)
    if int(fg.sum()) >= 64:
        lo = float(np.percentile(luma[fg], 2))
        hi = float(np.percentile(luma[fg], 98))
    else:
        lo, hi = 0.05, 0.90
    span = max(hi - lo, 0.08)
    norm = np.clip((luma - lo) / span, 0.0, 1.0)
    # Gentle S-curve / gamma lift so dark raven wigs still carry rich mid-silver detail
    # and bright blonde wigs don't blow out when tinted dark brown/slate.
    silver = 0.28 + 0.70 * np.power(norm, 0.85)
    # Keep pure-gutter pixels dark
    silver = np.where(luma <= 0.015, luma, silver)
    out_arr = np.empty_like(arr)
    out_arr[..., 0] = silver
    out_arr[..., 1] = silver
    out_arr[..., 2] = silver
    out_arr[..., 3] = alpha
    out = io.BytesIO()
    Image.fromarray(np.clip(out_arr * 255.0, 0, 255).astype(np.uint8), "RGBA").save(out, format="PNG")
    return out.getvalue(), "image/png"


def make_tintable_piece(
    wardrobe_dir: Path,
    slot: str,
    src_id: str,
    dst_id: str,
    label: str,
    extra_tags: list[str] | None = None,
) -> dict:
    src_meta_path = wardrobe_dir / slot / f"{src_id}.json"
    src_meta = json.loads(src_meta_path.read_text(encoding="utf-8"))
    src_glb_path = wardrobe_dir / src_meta["file"]
    doc, bin_bytes = read_glb(src_glb_path)

    # Rebuild bufferViews cleanly with neutralized baseColor images
    old_bvs = doc.get("bufferViews", [])
    img_bv_map: dict[int, tuple[bytes, str]] = {}
    for img in doc.get("images", []):
        bvi = img.get("bufferView")
        if bvi is None:
            continue
        bv = old_bvs[bvi]
        off = int(bv.get("byteOffset", 0))
        blen = int(bv["byteLength"])
        new_bytes, new_mime = neutralize_to_silver(bin_bytes[off : off + blen])
        img_bv_map[bvi] = (new_bytes, new_mime)
        img["mimeType"] = new_mime

    # Ensure material baseColorFactor is white so tinting multiplies cleanly
    for mat in doc.get("materials", []):
        pbr = mat.get("pbrMetallicRoughness")
        if isinstance(pbr, dict) and "baseColorFactor" in pbr:
            pbr["baseColorFactor"] = [1.0, 1.0, 1.0, 1.0]

    new_bin = bytearray()
    new_bvs = []
    for idx, bv in enumerate(old_bvs):
        while len(new_bin) % 4:
            new_bin.append(0)
        off = len(new_bin)
        if idx in img_bv_map:
            chunk = img_bv_map[idx][0]
        else:
            old_off = int(bv.get("byteOffset", 0))
            chunk = bin_bytes[old_off : old_off + int(bv["byteLength"])]
        new_bin.extend(chunk)
        nbv = dict(bv)
        nbv["byteOffset"] = off
        nbv["byteLength"] = len(chunk)
        new_bvs.append(nbv)
    doc["bufferViews"] = new_bvs

    dst_glb_rel = f"{slot}/{dst_id}.glb"
    dst_meta_rel = f"{slot}/{dst_id}.json"
    dst_glb_path = wardrobe_dir / dst_glb_rel
    dst_meta_path = wardrobe_dir / dst_meta_rel
    write_glb(dst_glb_path, doc, bytes(new_bin))

    fit = dict(src_meta.get("fit") or {})
    fit["tintable"] = True
    color_words = {"auburn", "blonde", "blond", "chestnut", "copper", "espresso", "midnight", "raven", "black", "silver", "brown", "red"}
    tags = [t for t in (src_meta.get("tags") or []) if t.lower() not in color_words]
    for t in ["tintable", "neutral-silver", *(extra_tags or [])]:
        if t not in tags:
            tags.append(t)

    now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    dst_meta = dict(src_meta)
    dst_meta.update({
        "id": dst_id,
        "slot": slot,
        "label": label,
        "tags": tags,
        "file": dst_glb_rel,
        "source": f"{src_meta.get('source', 'wardrobe')}+neutral-silver",
        "glbBytes": int(dst_glb_path.stat().st_size),
        "fit": fit,
        "updatedAt": now,
    })
    dst_meta_path.write_text(json.dumps(dst_meta, indent=2) + "\n", encoding="utf-8")

    # Upsert into wardrobe/index.json
    idx_path = wardrobe_dir / "index.json"
    idx_doc = json.loads(idx_path.read_text(encoding="utf-8"))
    pieces = idx_doc.setdefault("pieces", [])
    entry = {
        "id": dst_id,
        "slot": slot,
        "label": label,
        "tags": tags,
        "file": dst_glb_rel,
        "meta": dst_meta_rel,
        "mirror": bool(dst_meta.get("mirror", False)),
        "tris": int(dst_meta.get("tris", 0)),
        "verts": int(dst_meta.get("verts", 0)),
        "glbBytes": int(dst_meta["glbBytes"]),
    }
    replaced = False
    for i, existing in enumerate(pieces):
        if existing.get("slot") == slot and existing.get("id") == dst_id:
            pieces[i] = entry
            replaced = True
            break
    if not replaced:
        pieces.append(entry)
    pieces.sort(key=lambda e: (e.get("slot", ""), e.get("id", "")))
    idx_doc["updatedAt"] = now
    idx_path.write_text(json.dumps(idx_doc, indent=2) + "\n", encoding="utf-8")
    return entry


def main() -> None:
    p = argparse.ArgumentParser(description="Create neutral-silver tintable wardrobe piece variants")
    p.add_argument("--wardrobe-dir", default="packages/parahuman-data/wardrobe")
    p.add_argument("--slot", default="hair")
    p.add_argument("--src", required=True)
    p.add_argument("--dst", required=True)
    p.add_argument("--label", required=True)
    p.add_argument("--tag", action="append", default=[])
    args = p.parse_args()
    entry = make_tintable_piece(Path(args.wardrobe_dir).resolve(), args.slot, args.src, args.dst, args.label, args.tag)
    print(json.dumps(entry))


if __name__ == "__main__":
    main()
