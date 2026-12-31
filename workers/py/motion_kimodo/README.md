# `workers/py/motion_kimodo` — Stateless Kimodo Motion Kernel

Quarantined Python compute kernel for [NVIDIA Kimodo](https://github.com/nv-tlabs/kimodo) (`motion-job/1` → `motion-job-result/1` + SOMA-77 `.bvh`/`.npz`).

- **Orchestrator:** Go CLI `studio motion generate` (`cmd/studio/motion_generate.go`)
- **Downstream retarget & verifier:** TypeScript `@asset-studio/motion` (`SOMA-77 → mpfb-123` + Best-of-$N$ Step 1 humanoid audit)

## Setup (`gpu-lab` or Google Colab)

```bash
bash workers/py/motion_kimodo/setup.sh
```

On `gpu-lab`, `setup.sh` and `run_job.py` automatically place the virtualenv and HuggingFace cache under `/mnt/den-nas-dev/gpu-lab/kimodo` so local root storage stays free. Stop ComfyUI (or pass `--text-encoder-device cpu`) before running GPU inference when VRAM is shared.

## Licensing Notes

- **Code (`nv-tlabs/kimodo`):** Apache-2.0
- **`Kimodo-SOMA-RP-v1` (`kimodo-soma-rp`):** NVIDIA Open Model License Agreement (RigPlay mocap)
- **`Kimodo-SOMA-SEED-v1` (`kimodo-soma-seed`):** Open BONES-SEED data
- **Text encoder:** LLM2Vec over Meta-Llama-3-8B-Instruct (Meta Llama 3 Community License)

## Cutting a seed out of a take

`cut_seed.py loop` makes a seamless stride on the spot, and `cut_seed.py part` cuts out a passage such as sitting down. `cut_seed.py lie` is for a passage that begins or ends lying down, such as getting into bed: the hips go where the take has them, and the feet of whoever stands are over the origin. Unlike `studio motion retarget --emit-soma-seed` it keeps how the hips go up and down. `--help` says more. It needs only numpy and scipy, and no GPU.

## Colab Batch Workflow

```bash
# 1. Emit self-contained motion-job/1 bundle locally:
./bin/studio motion generate docs/motion/specs/foundry/blacksmith_hammer_loop_a.choreo.json \
  --seeds 1,2,3,4,5,6,7,8 --colab-out ./local/kimodo-batch

# 2. In a Google Colab GPU cell (after uploading ./local/kimodo-batch):
#    !python colab_runner.py --bundle /content/kimodo-batch --model kimodo-soma-rp

# 3. Ingest returned output/, run canonical retarget + Step 1 audit + Best-of-N selection:
./bin/studio motion generate docs/motion/specs/foundry/blacksmith_hammer_loop_a.choreo.json \
  --ingest-result ./local/kimodo-batch/output \
  --reference-rig ./character.glb --rig mpfb-123 --station anvil_work \
  --out ./out/hammer_anvil_loop_a.glb
```
