import { Vector3 } from 'three';
import { auditGlbAnimation, type AuditGlbOptions, type AuditGlbReport } from '@asset-studio/motion';
import { getFamilySpec } from './data.js';
import { parseGlbBinary } from './export.js';
import type {
  ParabotManifest,
  ParabotModel,
  ParabotValidationIssue,
  ParabotValidationReport,
} from './types.js';

function getBit64(mask: readonly [number, number], bit: number): boolean {
  if (bit < 32) return ((mask[0] >>> bit) & 1) === 1;
  return ((mask[1] >>> (bit - 32)) & 1) === 1;
}

export interface ValidateParabotOptions {
  glb?: ArrayBuffer;
  runMotionAudit?: boolean;
  motionAuditOptions?: Omit<AuditGlbOptions, 'targetRig'>;
}

/**
 * Validates a `ParabotModel` (and optional exported GLB) against all `parabot-v1` contract invariants.
 */
export async function validateParabotModel(
  model: ParabotModel,
  options: ValidateParabotOptions = {},
): Promise<ParabotValidationReport> {
  const issues: ParabotValidationIssue[] = [];
  const manifest: ParabotManifest = model.manifest;
  const family = getFamilySpec(model.family);

  const err = (code: string, message: string, extra?: { partId?: number; socket?: string }) =>
    issues.push({ severity: 'error', code, message, ...extra });

  // 1. Part IDs, visMask, cascade/stump/weakpoint references
  const partById = new Map(manifest.parts.map((p) => [p.partId, p]));
  const seenIds = new Set<number>();
  let stumpCount = 0;

  for (const p of manifest.parts) {
    if (p.partId < 0 || p.partId > 63 || !Number.isInteger(p.partId)) {
      err('PART_ID_RANGE', `Invalid partId ${p.partId} on "${p.slot}" (must be integer 0..63)`, { partId: p.partId });
    }
    if (seenIds.has(p.partId)) {
      err('DUPLICATE_PART_ID', `Duplicate partId ${p.partId}`, { partId: p.partId });
    }
    seenIds.add(p.partId);

    const bit = getBit64(manifest.crowd.initialVisMask, p.partId);
    if (bit !== p.initialVisible) {
      err(
        'VISMASK_MISMATCH',
        `partId ${p.partId} (${p.slot}) has initialVisible=${p.initialVisible} but initialVisMask bit is ${bit ? 1 : 0}`,
        { partId: p.partId },
      );
    }

    if (p.kind === 'stump') {
      stumpCount++;
      if (p.initialVisible) {
        err('STUMP_INITIALLY_VISIBLE', `Stump partId ${p.partId} (${p.slot}) must have initialVisible=false`, {
          partId: p.partId,
        });
      }
    }

    if (p.damage?.revealStumpPartId !== undefined) {
      const target = partById.get(p.damage.revealStumpPartId);
      if (!target || target.kind !== 'stump') {
        err(
          'INVALID_REVEAL_STUMP',
          `partId ${p.partId} (${p.slot}) revealStumpPartId=${p.damage.revealStumpPartId} does not resolve to a stump`,
          { partId: p.partId },
        );
      }
    }

    for (const cid of p.damage?.cascadePartIds ?? []) {
      if (!partById.has(cid)) {
        err('INVALID_CASCADE_PART', `partId ${p.partId} cascadePartIds references missing partId ${cid}`, {
          partId: p.partId,
        });
      }
    }

    if (!model.boneByName.has(p.bone)) {
      err('UNKNOWN_PART_BONE', `partId ${p.partId} (${p.slot}) references unknown bone "${p.bone}"`, {
        partId: p.partId,
      });
    }
  }

  for (const wp of manifest.weakpoints) {
    if (!partById.has(wp.partId)) {
      err('INVALID_WEAKPOINT_OWNER', `Weakpoint "${wp.id}" partId=${wp.partId} not found`);
    }
    for (const pid of wp.protectedByPartIds) {
      const blocker = partById.get(pid);
      if (!blocker || !blocker.damage?.detachable) {
        err('INVALID_WEAKPOINT_PROTECTOR', `Weakpoint "${wp.id}" protectedByPartId=${pid} must be a detachable part`);
      }
    }
  }

  // 2. Contiguous slices[] and primitiveCount === 1 in merged mode
  if (manifest.exportMode === 'merged') {
    const drawSum = manifest.crowd.meshes.reduce((acc, m) => acc + m.primitiveCount, 0);
    if (drawSum !== manifest.crowd.drawCallCount) {
      err('DRAW_CALL_SUM_MISMATCH', `drawCallCount=${manifest.crowd.drawCallCount} !== sum(primitiveCount)=${drawSum}`);
    }
    for (const cm of manifest.crowd.meshes) {
      if (cm.primitiveCount !== 1) {
        err('NON_SINGLE_PRIMITIVE', `Merged mesh "${cm.meshName}" must have primitiveCount=1, got ${cm.primitiveCount}`);
      }
      const bucketSlices = manifest.parts
        .flatMap((p) => p.slices.filter((s) => s.meshName === cm.meshName))
        .sort((a, b) => a.indexStart - b.indexStart);
      let cursorI = 0;
      let cursorV = 0;
      for (const sl of bucketSlices) {
        if (sl.indexCount % 3 !== 0) {
          err('SLICE_INDEX_MOD3', `Slice on "${cm.meshName}" has indexCount=${sl.indexCount} not divisible by 3`);
        }
        if (sl.indexStart !== cursorI) {
          err('SLICE_INDEX_GAP', `Slice gap/overlap on "${cm.meshName}": expected indexStart=${cursorI}, got ${sl.indexStart}`);
        }
        if (sl.vertexStart !== cursorV) {
          err('SLICE_VERTEX_GAP', `Slice gap/overlap on "${cm.meshName}": expected vertexStart=${cursorV}, got ${sl.vertexStart}`);
        }
        cursorI += sl.indexCount;
        cursorV += sl.vertexCount;
      }
      if (cursorI !== cm.indexCount || cursorV !== cm.vertexCount) {
        err(
          'SLICE_TOTAL_MISMATCH',
          `Merged mesh "${cm.meshName}" slices sum to (${cursorV}v, ${cursorI}i) !== crowd.meshes (${cm.vertexCount}v, ${cm.indexCount}i)`,
        );
      }
    }
  }

  // 3. Strict 1-bone rigid weights + _PARABOT_PART_ID check on live SkinnedMeshes
  let maxWeightsPerVertex = 0;
  for (const sm of model.skinnedMeshes) {
    const sw = sm.geometry.getAttribute('skinWeight');
    const si = sm.geometry.getAttribute('skinIndex');
    const pidAttr = sm.geometry.getAttribute('_PARABOT_PART_ID');
    if (!sw || !si) {
      err('MISSING_SKIN_ATTRS', `SkinnedMesh "${sm.name}" missing skinIndex/skinWeight attributes`);
      continue;
    }
    if (!pidAttr) {
      err('MISSING_PART_ID_ATTR', `SkinnedMesh "${sm.name}" missing _PARABOT_PART_ID attribute`);
    }
    for (let i = 0; i < sw.count; i++) {
      let active = 0;
      const w0 = sw.getX(i);
      const w1 = sw.getY(i);
      const w2 = sw.getZ(i);
      const w3 = sw.getW(i);
      if (w0 > 1e-6) active++;
      if (w1 > 1e-6) active++;
      if (w2 > 1e-6) active++;
      if (w3 > 1e-6) active++;
      if (active > maxWeightsPerVertex) maxWeightsPerVertex = active;
      if (Math.abs(w0 - 1) > 1e-5 || w1 > 1e-6 || w2 > 1e-6 || w3 > 1e-6) {
        err('NON_RIGID_WEIGHT', `Vertex ${i} on "${sm.name}" violates strict [1,0,0,0] rigid skin weight`);
        break;
      }
      if (pidAttr) {
        const pid = pidAttr.getX(i);
        if (!seenIds.has(pid)) {
          err('UNKNOWN_VERTEX_PART_ID', `Vertex ${i} on "${sm.name}" carries unknown _PARABOT_PART_ID=${pid}`);
          break;
        }
      }
    }
  }

  // 4. Socket sealing & exact canonical reconstruction check
  model.root.updateMatrixWorld(true);
  let maxSocketGapM = 0;
  for (const [sockName, sock] of Object.entries(manifest.sockets)) {
    const b = model.boneByName.get(sock.bone);
    if (!b) {
      err('UNKNOWN_SOCKET_BONE', `Socket "${sockName}" references unknown bone "${sock.bone}"`, { socket: sockName });
      continue;
    }
    const worldP = new Vector3(sock.localOffset[0], sock.localOffset[1], sock.localOffset[2]).applyMatrix4(b.matrixWorld);
    const declP = new Vector3(sock.worldPosition[0], sock.worldPosition[1], sock.worldPosition[2]);
    const reconErr = worldP.distanceTo(declP);
    if (reconErr > maxSocketGapM) maxSocketGapM = reconErr;
    if (reconErr > 1e-4) {
      err(
        'SOCKET_RECON_DRIFT',
        `Socket "${sockName}" bone-local reconstruction differs from worldPosition by ${(reconErr * 1000).toFixed(3)}mm`,
        { socket: sockName },
      );
    }

    for (const [slotName, slotSpec] of Object.entries(family.slots)) {
      if (slotSpec.attachTo === sockName && slotSpec.definesBoneOrigin && !slotSpec.passThroughBones) {
        const childPart = manifest.parts.find((p) => p.slot === slotName);
        if (childPart) {
          const cb = model.boneByName.get(childPart.bone);
          if (cb) {
            const cbPos = new Vector3().setFromMatrixPosition(cb.matrixWorld);
            const gap = cbPos.distanceTo(worldP);
            if (gap > maxSocketGapM) maxSocketGapM = gap;
            if (gap > 0.002) {
              err(
                'SOCKET_GAP',
                `Slot "${slotName}" bone "${childPart.bone}" gap to socket "${sockName}" is ${(gap * 1000).toFixed(2)}mm (> 2mm)`,
                { socket: sockName, partId: childPart.partId },
              );
            }
          }
        }
      }
    }
  }

  // 5. Optional exported GLB inspection + @asset-studio/motion auditGlbAnimation
  let motionAudit: AuditGlbReport | undefined;
  if (options.glb) {
    const parsed = parseGlbBinary(options.glb);
    const gltfMeshes = (parsed.json.meshes as Array<{ name?: string; primitives?: Array<{ attributes?: Record<string, number> }> }>) ?? [];
    for (const gm of gltfMeshes) {
      for (const prim of gm.primitives ?? []) {
        if (prim.attributes?.['_PARABOT_PART_ID'] === undefined) {
          err('GLB_MISSING_PART_ID_ATTR', `Exported GLB mesh "${gm.name ?? '(unnamed)'}" primitive missing _PARABOT_PART_ID`);
        }
      }
    }

    if (options.runMotionAudit) {
      motionAudit = await auditGlbAnimation(options.glb, {
        targetRig: family.rigProfile,
        ...options.motionAuditOptions,
      });
      if (!motionAudit.ok) {
        const failMsgs = motionAudit.issues
          .filter((i) => i.severity === 'error')
          .map((i) => `[${i.code}] ${i.message}`)
          .join('; ');
        err('MOTION_AUDIT_FAILED', `auditGlbAnimation(${family.rigProfile}) failed: ${failMsgs || motionAudit.status}`);
      }
    }
  }

  return {
    ok: issues.every((i) => i.severity !== 'error'),
    issues,
    stats: {
      partCount: manifest.parts.length,
      boneCount: model.bones.length,
      drawCallCount: manifest.crowd.drawCallCount,
      maxWeightsPerVertex,
      maxSocketGapM,
      stumpCount,
      weakpointCount: manifest.weakpoints.length,
    },
    ...(motionAudit ? { motionAudit } : {}),
  };
}
