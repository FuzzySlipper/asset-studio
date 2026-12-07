//! `vdtm-bake`: Optional native wgpu Bone-Local VDTM inspector, renderer, offline baker, and batch runner.

mod vdtm_cmd;

use std::path::PathBuf;

use anyhow::Result;
use clap::{Parser, Subcommand};

#[derive(Debug, Parser)]
#[command(
    name = "vdtm-bake",
    version,
    about = "Native GPU Bone-Local VDTM (.rvdtm) renderer, inspector, baker, and batch tool"
)]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Debug, Subcommand)]
enum Commands {
    /// Inspect a compact binary `.rvdtm` character asset (geometry, views, clips, exact VRAM).
    VdtmInspect {
        /// Path to `.rvdtm` binary asset.
        model: PathBuf,
    },
    /// Render one live GPU Bone-Local VDTM frame from a `.rvdtm` asset.
    VdtmRender {
        model: PathBuf,
        #[arg(long)]
        out: PathBuf,
        #[arg(long)]
        head: Option<PathBuf>,
        #[arg(long)]
        weapon: Option<PathBuf>,
        #[arg(long, default_value_t = 0.5)]
        weapon_grip_u: f32,
        #[arg(long, default_value_t = 0.85)]
        weapon_grip_v: f32,
        #[arg(long)]
        clip: Option<String>,
        #[arg(long, default_value_t = 0.0)]
        time: f32,
        #[arg(long)]
        blend_clip: Option<String>,
        #[arg(long, default_value_t = 0.0)]
        blend_time: f32,
        #[arg(long, default_value_t = 0.0)]
        blend_weight: f32,
        #[arg(long, default_value_t = 0.0, allow_hyphen_values = true)]
        az: f32,
        #[arg(long, allow_hyphen_values = true)]
        pitch: Option<f32>,
        #[arg(long, default_value_t = 320)]
        size: u32,
        #[arg(long, default_value_t = 1.18)]
        ortho_pad: f32,
        #[arg(long, default_value_t = 10.0)]
        sharpness: f32,
        #[arg(long, default_value_t = rvdtm::HEAD_SHARPNESS)]
        head_sharpness: f32,
        #[arg(long)]
        lock_body: bool,
        #[arg(long)]
        no_trim: bool,
        #[arg(long, default_value_t = 0)]
        face_eye: u32,
        #[arg(long, default_value_t = 0)]
        face_mouth: u32,
        #[arg(long)]
        no_face: bool,
    },
    /// GPU-accelerated offline sprite-sheet baker reading directly from a `.rvdtm` binary asset.
    VdtmBake {
        model: PathBuf,
        #[arg(long)]
        clip: String,
        #[arg(long, default_value = "all8")]
        facing: String,
        #[arg(long)]
        out_dir: PathBuf,
        #[arg(long)]
        head: Option<PathBuf>,
        #[arg(long)]
        weapon: Option<PathBuf>,
        #[arg(long, default_value_t = 0.5)]
        weapon_grip_u: f32,
        #[arg(long, default_value_t = 0.85)]
        weapon_grip_v: f32,
        #[arg(long, allow_hyphen_values = true)]
        pitch: Option<f32>,
        #[arg(long, default_value_t = 160)]
        height: u32,
        #[arg(long)]
        frames: Option<u32>,
        #[arg(long, default_value_t = 1.18)]
        ortho_pad: f32,
        #[arg(long)]
        per_facing_root: Option<PathBuf>,
    },
    /// Benchmark real hardware GPU throughput (FPS & VRAM) of a `.rvdtm` asset.
    VdtmBench {
        model: PathBuf,
        #[arg(long)]
        head: Option<PathBuf>,
        #[arg(long)]
        weapon: Option<PathBuf>,
        #[arg(long, default_value_t = 0.5)]
        weapon_grip_u: f32,
        #[arg(long, default_value_t = 0.85)]
        weapon_grip_v: f32,
        #[arg(long, default_value_t = 1000)]
        frames: u32,
        #[arg(long, default_value_t = 320)]
        size: u32,
        #[arg(long)]
        with_readback: bool,
    },
    /// Batch-render a JSON sequence of live GPU VDTM shots sharing resident VRAM assets.
    VdtmBatch {
        #[arg(long)]
        spec: PathBuf,
    },
}

fn main() -> Result<()> {
    let cli = Cli::parse();
    match cli.command {
        Commands::VdtmInspect { model } => vdtm_cmd::cmd_vdtm_inspect(&model),
        Commands::VdtmRender {
            model,
            out,
            head,
            weapon,
            weapon_grip_u,
            weapon_grip_v,
            clip,
            time,
            blend_clip,
            blend_time,
            blend_weight,
            az,
            pitch,
            size,
            ortho_pad,
            sharpness,
            head_sharpness,
            lock_body,
            no_trim,
            face_eye,
            face_mouth,
            no_face,
        } => vdtm_cmd::cmd_vdtm_render(
            &model,
            &out,
            head.as_deref(),
            weapon.as_deref(),
            [weapon_grip_u, weapon_grip_v],
            clip.as_deref(),
            time,
            blend_clip.as_deref(),
            blend_time,
            blend_weight,
            az,
            pitch,
            size,
            ortho_pad,
            sharpness,
            head_sharpness,
            lock_body,
            no_trim,
            face_eye,
            face_mouth,
            no_face,
        ),
        Commands::VdtmBake {
            model,
            clip,
            facing,
            out_dir,
            head,
            weapon,
            weapon_grip_u,
            weapon_grip_v,
            pitch,
            height,
            frames,
            ortho_pad,
            per_facing_root,
        } => vdtm_cmd::cmd_vdtm_bake(
            &model,
            &clip,
            &facing,
            &out_dir,
            head.as_deref(),
            weapon.as_deref(),
            [weapon_grip_u, weapon_grip_v],
            pitch,
            height,
            frames,
            ortho_pad,
            per_facing_root.as_deref(),
        ),
        Commands::VdtmBench {
            model,
            head,
            weapon,
            weapon_grip_u,
            weapon_grip_v,
            frames,
            size,
            with_readback,
        } => vdtm_cmd::cmd_vdtm_bench(
            &model,
            head.as_deref(),
            weapon.as_deref(),
            [weapon_grip_u, weapon_grip_v],
            frames,
            size,
            with_readback,
        ),
        Commands::VdtmBatch { spec } => vdtm_cmd::cmd_vdtm_batch(&spec),
    }
}
