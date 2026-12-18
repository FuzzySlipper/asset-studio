/**
 * Canonical tack & anatomy slot fitter (`mountTackPiece`) for `@asset-studio/paracritter`
 * (Workstream F, #11911).
 *
 * Supports:
 * 1. Guarded canonical slot validation (never throws on unsupported slots; explicitly
 *    rejects `'wings'` as contract joints rather than a tack slot).
 * 2. Built-in canonical presets (`saddle`, `harness`, `bridle`, `collar`, `horns`,
 *    `antlers`, `saddlebags`, `barding`, `mane_crest`).
 * 3. Custom external `BufferGeometry` fitting via `fitBoneBoxGeometries` (`utils/bone-box.ts`)
 *    + `make_shells.py`-style `applyTackBodyClearance` + `tintable` dyeing.
 * 4. Clean rigid bone-parented attachment (under `rig.bonesByName.get(boneName)`) and
 *    skinned attachment (under `tackGroup` bound to `rig.skeleton`), both exporting
 *    natively to binary GLB.
 */
import { Group, Matrix4, Mesh, Vector3, type BufferGeometry, type Material, type Vector3Tuple } from 'three';
import type { SpeciesKernelCapabilities } from '../kernel/species-kernel.js';
import type { CritterLiveRig, CritterMorphEvaluation } from '../kernel/types.js';
import { fitBoneBoxGeometries, type BoneBoxFitSpec } from '../utils/bone-box.js';
import { applyTackBodyClearance, buildBodySurfaceCloud, buildTrunkBodyCloud } from './clearance.js';
import { createTintableTackMaterial } from './materials.js';
import { buildBuiltinTackPreset, instantiateTackPartMesh, type BuiltTackPart } from './pieces.js';
import {
  WINGS_NOT_A_TACK_SLOT_REASON,
  defaultConflictingTackSlots,
  isForbiddenWingSlot,
  normalizeCanonicalTackSlot,
  type BuiltinTackPresetId,
  type CanonicalTackSlotId,
  type MountedTackPiece,
  type TackEquipResult,
  type TackPieceSpec,
  type TackSlotSupportInfo,
} from './types.js';

/** Check whether a canonical (or aliased) tack slot is supported on a species without throwing. */
export function inspectTackSlotSupport(
  slotId: string,
  capabilities: SpeciesKernelCapabilities,
  morph: CritterMorphEvaluation,
  rig: CritterLiveRig,
): TackSlotSupportInfo {
  if (isForbiddenWingSlot(slotId)) {
    return {
      requestedSlot: slotId,
      canonicalSlot: null,
      supported: false,
      bone: null,
      reason: WINGS_NOT_A_TACK_SLOT_REASON,
    };
  }

  const canonical = normalizeCanonicalTackSlot(slotId);
  if (!canonical) {
    return {
      requestedSlot: slotId,
      canonicalSlot: null,
      supported: false,
      bone: null,
      reason: `Unknown tack slot "${slotId}". Canonical slots: horns, bridle, collar, mane_crest, saddle, saddlebags, barding, harness.`,
    };
  }

  if (!capabilities.supportedTackSlots.has(canonical)) {
    return {
      requestedSlot: slotId,
      canonicalSlot: canonical,
      supported: false,
      bone: null,
      reason:
        capabilities.unsupportedTackSlots[canonical] ??
        `Species "${capabilities.rigProfile}" has no valid bone/anchor for tack slot "${canonical}".`,
    };
  }

  const anchor = morph.anchors[canonical];
  const boneName = anchor?.bone ?? null;
  if (!boneName || !rig.bonesByName.has(boneName)) {
    return {
      requestedSlot: slotId,
      canonicalSlot: canonical,
      supported: false,
      bone: null,
      reason: `Resolved bone "${boneName ?? '(none)'}" for tack slot "${canonical}" is missing from the live skeleton.`,
    };
  }

  return {
    requestedSlot: slotId,
    canonicalSlot: canonical,
    supported: true,
    bone: boneName,
  };
}

/** Species-proportional default `bone-box` extents for custom imported geometries per canonical slot. */
function defaultBoneBoxForSlot(
  slot: CanonicalTackSlotId,
  morph: CritterMorphEvaluation,
  boneName: string,
): BoneBoxFitSpec {
  const H = Math.max(morph.bounds.heightM, 0.25);
  const W = Math.max(morph.bounds.widthM, 0.12);
  const L = Math.max(morph.bounds.depthM, 0.25);
  const head = morph.landmarks.head ?? [0, H * 0.8, L * 0.3];
  const snout = morph.landmarks.snout_tip ?? [0, H * 0.76, L * 0.45];
  const headSpan = Math.max(0.1, Math.hypot(snout[0] - head[0], snout[1] - head[1], snout[2] - head[2]));

  switch (slot) {
    case 'horns':
      return {
        bone: boneName,
        boxMinM: [headSpan * 0.14, 0.0, -headSpan * 0.35],
        boxMaxM: [headSpan * 0.72, headSpan * 0.82, headSpan * 0.22],
        mirror: true,
      };
    case 'bridle':
      return {
        bone: boneName,
        boxMinM: [-headSpan * 0.34, -headSpan * 0.28, -headSpan * 0.48],
        boxMaxM: [headSpan * 0.34, headSpan * 0.28, headSpan * 0.48],
      };
    case 'collar':
      return {
        bone: boneName,
        boxMinM: [-W * 0.32, -H * 0.14, -H * 0.14],
        boxMaxM: [W * 0.32, H * 0.14, H * 0.14],
      };
    case 'mane_crest':
      return {
        bone: boneName,
        boxMinM: [-W * 0.12, -H * 0.08, -L * 0.22],
        boxMaxM: [W * 0.12, H * 0.16, L * 0.22],
      };
    case 'saddle':
      return {
        bone: boneName,
        boxMinM: [-W * 0.48, -H * 0.10, -L * 0.20],
        boxMaxM: [W * 0.48, H * 0.14, L * 0.20],
      };
    case 'saddlebags':
      return {
        bone: boneName,
        boxMinM: [W * 0.34, -H * 0.18, -L * 0.12],
        boxMaxM: [W * 0.56, H * 0.06, L * 0.12],
        mirror: true,
      };
    case 'barding':
      return {
        bone: boneName,
        boxMinM: [-W * 0.52, -H * 0.22, -L * 0.24],
        boxMaxM: [W * 0.52, H * 0.20, L * 0.26],
      };
    case 'harness':
      return {
        bone: boneName,
        boxMinM: [-W * 0.52, -H * 0.20, -L * 0.22],
        boxMaxM: [W * 0.52, H * 0.18, L * 0.26],
      };
  }
}

export interface MountTackContext {
  spec: TackPieceSpec;
  capabilities: SpeciesKernelCapabilities;
  morph: CritterMorphEvaluation;
  rig: CritterLiveRig;
  tackGroup: Group;
  /** Established rest bind matrix from `body.skin` so skinned tack never recalculates boneInverses (R11911-2). */
  restBindMatrix?: Matrix4;
  castShadow: boolean;
  receiveShadow: boolean;
  /** Callback to unequip an existing conflicting/same-slot piece before mounting. */
  unequipExistingSlot: (slot: CanonicalTackSlotId) => boolean;
}

/** Dispose all geometries, textures, and materials owned by a `MountedTackPiece` and detach it cleanly. */
export function disposeMountedTackPiece(piece: MountedTackPiece): void {
  for (const m of piece.meshes) {
    m.removeFromParent();
    m.geometry.dispose();
    const mats: Material[] = Array.isArray(m.material) ? m.material : [m.material];
    for (const mat of mats) {
      const std = mat as { map?: { dispose?: () => void } };
      std.map?.dispose?.();
      mat.dispose();
    }
  }
  piece.object.removeFromParent();
}

/**
 * Fit and mount a canonical tack or anatomy piece onto a live `CritterModel` rig.
 * Never throws on unsupported slots — returns `{ ok: false, supported: false, reason }`.
 */
export function mountTackPiece(ctx: MountTackContext): TackEquipResult {
  const { spec, capabilities, morph, rig, tackGroup, castShadow, receiveShadow } = ctx;
  const pieceId = (spec.id?.trim() || spec.preset || spec.slot).toLowerCase();

  const support = inspectTackSlotSupport(spec.slot, capabilities, morph, rig);
  if (!support.supported || !support.canonicalSlot || !support.bone) {
    return {
      ok: false,
      slot: spec.slot,
      canonicalSlot: support.canonicalSlot,
      pieceId,
      supported: false,
      reason: support.reason ?? `Tack slot "${spec.slot}" is not supported on this species.`,
      replacedSlots: [],
      clearanceAppliedM: 0,
    };
  }

  const slot = support.canonicalSlot;
  const primaryBone = support.bone;
  const nearest = spec.tint?.nearest ?? capabilities.paint.sampler === 'nearest';

  // Unequip existing piece in the same slot or mutually exclusive slots (e.g. saddle <-> harness)
  const replacedSlots: string[] = [];
  if (ctx.unequipExistingSlot(slot)) {
    replacedSlots.push(slot);
  }
  const conflicts = spec.conflictsWith ?? defaultConflictingTackSlots(slot);
  for (const conflictSlot of conflicts) {
    if (conflictSlot !== slot && ctx.unequipExistingSlot(conflictSlot)) {
      replacedSlots.push(conflictSlot);
    }
  }

  let builtParts: BuiltTackPart[] = [];
  let reinEndpoints: MountedTackPiece['reinEndpoints'];
  let riderSeatWorld: Vector3Tuple | undefined;

  if (spec.geometries && spec.geometries.length > 0) {
    // Custom bone-box fitted geometry path + make_shells.py body-clearance pass + tintable material
    const anchor = morph.anchors[slot];
    const anchorOrigin = anchor
      ? new Vector3(...anchor.worldPosition)
      : new Vector3(...(morph.landmarks.back_mid ?? [0, 0, 0]));
    const baseFit = defaultBoneBoxForSlot(slot, morph, primaryBone);
    const mergedFit: BoneBoxFitSpec = {
      ...baseFit,
      ...(spec.fit ?? {}),
      bone: primaryBone,
    };
    const fitted = fitBoneBoxGeometries(spec.geometries, anchorOrigin, mergedFit, 1.0, spec.tweak);
    const allGeoms: BufferGeometry[] = [...fitted.left, ...(fitted.right ?? [])];

    const trunkOnly = spec.clearance?.trunkRegionsOnly ?? (slot === 'saddle' || slot === 'barding' || slot === 'harness' || slot === 'saddlebags');
    const cloud = trunkOnly
      ? buildTrunkBodyCloud(morph.skinPositions, morph.skinNormals, morph.topology.regions)
      : buildBodySurfaceCloud(morph.skinPositions, morph.skinNormals, morph.topology.regions, null);

    const clearanceMode =
      spec.clearance?.mode ??
      (slot === 'saddle' || slot === 'saddlebags' ? 'dorsal' : 'surface-push');

    const mat = createTintableTackMaterial({
      name: `tack.${pieceId}.custom`,
      kind: slot === 'horns' ? 'horn' : slot === 'barding' ? 'metal' : 'leather',
      tintHex: spec.tint?.primary ?? (slot === 'horns' ? '#cbbca2' : '#5e3920'),
      roughness: spec.tint?.roughness,
      metalness: spec.tint?.metalness,
      nearest,
    });

    builtParts = allGeoms.map((geom, idx) => {
      const applied = applyTackBodyClearance(geom, cloud, {
        ...spec.clearance,
        mode: clearanceMode,
        clearanceM: spec.clearance?.clearanceM ?? 0.016,
      });
      return {
        name: `tack.${pieceId}.part_${idx}`,
        geometry: geom,
        material: idx === 0 ? mat : mat.clone(),
        boneName: primaryBone,
        clearanceAppliedM: applied,
      };
    });
    if (slot === 'saddle') {
      let maxY = -Infinity;
      for (const part of builtParts) {
        part.geometry.computeBoundingBox();
        if (part.geometry.boundingBox && part.geometry.boundingBox.max.y > maxY) {
          maxY = part.geometry.boundingBox.max.y;
        }
      }
      if (Number.isFinite(maxY)) {
        riderSeatWorld = [
          Number(anchorOrigin.x.toFixed(4)),
          Number((maxY + 0.005).toFixed(4)),
          Number(anchorOrigin.z.toFixed(4)),
        ];
      }
    }
  } else {
    const preset: BuiltinTackPresetId =
      spec.preset ??
      (spec.slot.trim().toLowerCase() === 'antlers' ? 'antlers' : (slot as BuiltinTackPresetId));
    const presetRes = buildBuiltinTackPreset({
      slot,
      preset,
      pieceId,
      morph,
      rig,
      restPose: capabilities.restPose,
      primaryBone,
      boneMap: capabilities.boneMap,
      tint: spec.tint,
      clearance: spec.clearance,
      options: spec.options,
      nearest,
    });
    builtParts = presetRes.parts;
    reinEndpoints = presetRes.reinEndpoints;
    riderSeatWorld = presetRes.riderSeatWorld;
  }

  // Instantiate & attach every part (rigid parts parented directly under their owning bone;
  // skinned multi-bone parts like reins parented under `tackGroup` bound to `rig.skeleton`).
  const pieceRoot = new Group();
  pieceRoot.name = `tack.${slot}.${pieceId}`;
  pieceRoot.userData.tackSlot = slot;
  pieceRoot.userData.tackId = pieceId;

  const meshes: Mesh[] = [];
  const boneSet = new Set<string>();
  let hasSkinned = false;
  let maxClearance = 0;

  for (const part of builtParts) {
    const mesh = instantiateTackPartMesh(part, rig, castShadow, receiveShadow, ctx.restBindMatrix);
    mesh.userData.tackSlot = slot;
    mesh.userData.tackId = pieceId;
    meshes.push(mesh);
    if (part.boneNames && part.boneNames.length > 0) {
      for (const bn of part.boneNames) boneSet.add(bn);
    } else {
      boneSet.add(part.boneName);
    }
    if (part.clearanceAppliedM > maxClearance) maxClearance = part.clearanceAppliedM;

    if (part.skinned) {
      hasSkinned = true;
      tackGroup.add(mesh);
    } else {
      const parentBone = rig.bonesByName.get(part.boneName) ?? rig.bonesByName.get(primaryBone);
      if (parentBone) {
        parentBone.add(mesh);
      } else {
        pieceRoot.add(mesh);
      }
    }
  }

  if (pieceRoot.children.length > 0) {
    tackGroup.add(pieceRoot);
  }

  const mounted: MountedTackPiece = {
    id: pieceId,
    slot,
    mountKind: hasSkinned ? 'skinned' : 'rigid',
    boneNames: [...boneSet],
    object: pieceRoot,
    meshes,
    clearanceAppliedM: Number(maxClearance.toFixed(4)),
    ...(reinEndpoints ? { reinEndpoints } : {}),
    ...(riderSeatWorld ? { riderSeatWorld } : {}),
    spec: { ...spec, id: pieceId },
  };

  return {
    ok: true,
    slot: spec.slot,
    canonicalSlot: slot,
    pieceId,
    supported: true,
    replacedSlots,
    clearanceAppliedM: mounted.clearanceAppliedM,
    piece: mounted,
  };
}
