"""Stateless CPU HandPrior kernel. Read a batch of 30 Hz body poses on stdin.

Input uses the add-on's persona_T_body ordering, centimetres and xyzw local
rotations. Output is paired local digit rotation vectors, in radians. The
host retains its original wrist, camera path, props and timing.
"""
import json
import pickle
import sys
from pathlib import Path
from typing import Any

import numpy as np
import torch
from scipy.ndimage import gaussian_filter1d
from scipy.spatial.transform import Rotation


def body_features(frames: list[dict], offsets: np.ndarray, parents: list[int],
                  stats: dict[str, np.ndarray]) -> torch.Tensor:
    local = np.array([f["local"] for f in frames])
    world = np.empty((*local.shape[:-1], 3, 3))
    pos = np.empty((*local.shape[:-1], 3))
    for i, parent in enumerate(parents):
        rot = Rotation.from_quat(local[:, i]).as_matrix()
        if parent < 0:
            pos[:, i] = np.array([f["hipsCm"] for f in frames])
            world[:, i] = rot
        else:
            pos[:, i] = pos[:, parent] + world[:, parent] @ offsets[i]
            world[:, i] = world[:, parent] @ rot
    pos[:, :, (0, 2)] -= pos[0, 0, [0, 2]].copy()
    vel = np.diff(pos, axis=0, prepend=pos[:1])
    vel[0] = vel[min(1, len(vel)-1)]
    x = np.concatenate((
        (pos - stats["body_pos_mean"]) / stats["body_pos_std"],
        (vel - stats["body_vel_mean"]) / stats["body_vel_std"],
        local[:, :, [3, 0, 1, 2]],
    ), axis=2)
    return torch.from_numpy(x.astype(np.float32).reshape(len(x), -1))


def joint_vectors(raw: np.ndarray) -> np.ndarray:
    # The model stores the first two ROWS of each rotation.
    x, y = np.split(raw.reshape(-1, 6), 2, axis=-1)
    x /= np.maximum(np.linalg.norm(x, axis=1, keepdims=True), 1e-8)
    z = np.cross(x, y)
    z /= np.maximum(np.linalg.norm(z, axis=1, keepdims=True), 1e-8)
    m = np.stack((x, np.cross(z, x), z), axis=1)
    q = Rotation.from_matrix(m).as_quat().reshape(len(raw), 2, 19, 4)
    q[1:] *= np.cumprod(np.where((q[:-1] * q[1:]).sum(axis=-1, keepdims=True) < 0, -1, 1), axis=0)
    smooth = gaussian_filter1d(q, sigma=1.5, axis=0)
    return Rotation.from_quat(smooth.reshape(-1, 4)).as_rotvec().reshape(len(raw), 2, 19, 3)


@torch.inference_mode()
def infer(request: dict[str, Any], data: Path) -> dict:
    torch.set_num_threads(2)
    model = torch.jit.load(str(data / "model_torchscript.pt"), map_location="cpu").eval()
    # Normalization belongs to the upstream model installation, not a motion job.
    with (data / "persona_T_normalization_stats_150.pkl").open("rb") as stream:
        stats = pickle.load(stream)
    meta = json.loads((data / "model_meta.json").read_text())
    window, stride, past = meta["window_size"], meta["future_frame"], meta["past_frame"]
    result = {}
    for name, clip in request["clips"].items():
        torch.manual_seed(request.get("seed", 1))
        features = body_features(clip, np.asarray(request["offsetsCm"]), request["parents"], stats)
        history = torch.zeros(1, past, 2 * meta["hand_feat_dim"])
        chunks = []
        for start in range(0, len(clip), stride):
            block = features[start:start+window]
            padded = torch.cat([block, block[-1:].expand(window-len(block), -1)])
            generated = model(padded.unsqueeze(0), history, torch.ones(1))
            history = generated[:, -past:]
            chunks.append(generated[0, :min(stride, len(block))].cpu().numpy())
        result[name] = joint_vectors(np.concatenate(chunks)).round(6).tolist()
    return result


if __name__ == "__main__":
    json.dump(infer(json.load(sys.stdin), Path(sys.argv[1])), sys.stdout, allow_nan=False, separators=(",", ":"))
