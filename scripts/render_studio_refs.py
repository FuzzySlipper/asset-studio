#!/usr/bin/env python3
"""Render Asset Studio Three.js reference 2x2 contact sheets for parahuman-baselines.

Uses Asset Studio's exact live Three.js parahuman renderer (`createHuman`,
`applyFaceLayersLive`, `mountWardrobeOnHuman`, `retargetClipBetweenSkeletons`
with Mixamo Walking) inside headless Chromium to produce ground-truth parity
reference sheets in `/home/agent/dev/parahuman-baselines/studio_ref/<id>.png`.

Usage:
    python3 /home/agent/dev/asset-studio/scripts/render_studio_refs.py \
        [--cast /home/agent/dev/parahuman-baselines/visual_cast.json] \
        [--data /home/agent/dev/rusty-parahuman/data] \
        [--out /home/agent/dev/parahuman-baselines/studio_ref] \
        [--only 02_amiga_mercenary,06_amiga_wizard_robe]
"""

import argparse
import base64
import functools
import http.server
import json
import mimetypes
import socketserver
import subprocess
import tempfile
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ASSET_STUDIO = Path(__file__).resolve().parent.parent


class MultiRootHandler(http.server.BaseHTTPRequestHandler):
    routes: dict[str, Path] = {}
    bundle_js: bytes = b""

    def log_message(self, fmt, *args):
        pass

    def do_GET(self):
        url_path = self.path.split("?", 1)[0]
        if url_path == "/" or url_path == "/index.html":
            body = b'<!doctype html><html><body style="margin:0;background:#131b24"><script type="module" src="/app.js"></script></body></html>'
            self._send(200, "text/html", body)
            return
        if url_path == "/app.js":
            self._send(200, "application/javascript", self.bundle_js)
            return
        for prefix, root in self.routes.items():
            if url_path.startswith(prefix):
                rel = url_path[len(prefix) :].lstrip("/")
                fpath = (root / rel).resolve()
                if fpath.is_file() and str(fpath).startswith(str(root.resolve())):
                    ctype, _ = mimetypes.guess_type(str(fpath))
                    self._send(200, ctype or "application/octet-stream", fpath.read_bytes())
                    return
        self._send(404, "text/plain", b"not found")

    def _send(self, code: int, ctype: str, body: bytes):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)


def resolve_recipe(entry: dict, cast_dir: Path) -> dict:
    if entry.get("recipe_file"):
        recipe = json.loads((cast_dir / entry["recipe_file"]).read_text())
    else:
        recipe = json.loads(json.dumps(entry["recipe"]))
    ov = entry.get("overrides") or {}
    if ov.get("params"):
        recipe.setdefault("params", {}).update(ov["params"])
    if ov.get("wardrobe"):
        w = recipe.setdefault("wardrobe", {})
        for k, v in ov["wardrobe"].items():
            if v:
                w[k] = v
            else:
                w.pop(k, None)
    if ov.get("garmentTextures"):
        gt = recipe.setdefault("garmentTextures", {})
        for k, v in ov["garmentTextures"].items():
            if v:
                gt[k] = v
            else:
                gt.pop(k, None)
    return recipe


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--cast", default="/home/agent/dev/parahuman-baselines/visual_cast.json")
    ap.add_argument("--data", default="/home/agent/dev/rusty-parahuman/data")
    ap.add_argument("--clips", default="/home/agent/dev/parahuman-baselines/clips")
    ap.add_argument("--out", default="/home/agent/dev/parahuman-baselines/studio_ref")
    ap.add_argument("--walk-time", type=float, default=0.42)
    ap.add_argument("--tile", type=int, default=960)
    ap.add_argument("--only", default="")
    ns = ap.parse_args()

    cast_path = Path(ns.cast)
    cast_dir = cast_path.parent
    out_dir = Path(ns.out)
    out_dir.mkdir(parents=True, exist_ok=True)

    entries = json.loads(cast_path.read_text())["characters"]
    if ns.only.strip():
        wanted = {s.strip() for s in ns.only.split(",") if s.strip()}
        entries = [e for e in entries if e["id"] in wanted]
    if not entries:
        raise SystemExit("No matching cast entries")

    # Bundle studio-proof-entry.ts with esbuild
    with tempfile.TemporaryDirectory() as td:
        bundle_out = Path(td) / "app.js"
        esbuild = ASSET_STUDIO / "node_modules/.bin/esbuild"
        subprocess.run(
            [
                str(esbuild),
                str(ASSET_STUDIO / "scripts/studio-proof-entry.ts"),
                "--bundle",
                "--format=esm",
                "--platform=browser",
                f"--outfile={bundle_out}",
            ],
            cwd=str(ASSET_STUDIO),
            check=True,
        )
        bundle_js = bundle_out.read_bytes()

    handler_cls = type(
        "BoundHandler",
        (MultiRootHandler,),
        {
            "routes": {
                "/data/": Path(ns.data),
                "/clips/": Path(ns.clips),
            },
            "bundle_js": bundle_js,
        },
    )
    httpd = socketserver.ThreadingTCPServer(("127.0.0.1", 0), handler_cls)
    port = httpd.server_address[1]
    t = threading.Thread(target=httpd.serve_forever, daemon=True)
    t.start()

    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(
                headless=True,
                args=[
                    "--use-gl=angle",
                    "--use-angle=swiftshader",
                    "--enable-webgl",
                    "--ignore-gpu-blocklist",
                ],
            )
            page = browser.new_page(viewport={"width": ns.tile, "height": ns.tile})
            page.on("console", lambda msg: print(f"[browser:{msg.type}] {msg.text}") if msg.type == "error" else None)
            page.on("pageerror", lambda err: print(f"[pageerror] {err}"))
            page.goto(f"http://127.0.0.1:{port}/", wait_until="networkidle")
            page.wait_for_function("typeof window.__renderCharacter === 'function'", timeout=30000)

            for entry in entries:
                cid = entry["id"]
                req = {
                    "id": cid,
                    "lod": "low" if str(entry.get("lod", "medium")).lower() == "low" else "medium",
                    "walkTime": ns.walk_time,
                    "tile": ns.tile,
                    "overlay": bool(entry.get("overlay", False)),
                    "recipe": resolve_recipe(entry, cast_dir),
                }
                data_url = page.evaluate("window.__renderCharacter", req)
                png_bytes = base64.b64decode(data_url.split(",", 1)[1])
                dst = out_dir / f"{cid}.png"
                dst.write_bytes(png_bytes)
                print(f"studio_ref {cid} -> {dst} ({len(png_bytes)/1024:.1f} KB)")

            browser.close()
    finally:
        httpd.shutdown()


if __name__ == "__main__":
    main()
