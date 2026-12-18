import {
  BufferGeometry,
  CylinderGeometry,
  Float32BufferAttribute,
  Matrix4,
  Quaternion,
  SphereGeometry,
  TorusGeometry,
  Vector3,
} from 'three';
import { buildBevelBox, buildCarapaceShell } from '@asset-studio/proc-mesh';
import { getJointStyleSpec } from './data.js';
import type {
  ParabotJointStyleId,
  ParabotMaterialZoneId,
  ParabotStumpStyle,
} from './types.js';

export interface ZonedGeometryChunk {
  geometry: BufferGeometry;
  zone: ParabotMaterialZoneId;
}

export interface TwoHalfJointGeometry {
  proximal: ZonedGeometryChunk[];
  distal: ZonedGeometryChunk[];
}

function normalizeGeometry(geo: BufferGeometry, matrix?: Matrix4): BufferGeometry {
  const g = geo.index ? geo.toNonIndexed() : geo.clone();
  if (matrix) {
    g.applyMatrix4(matrix);
  }
  if (!g.getAttribute('normal')) {
    g.computeVertexNormals();
  }
  const pos = g.getAttribute('position');
  if (!g.getAttribute('uv')) {
    const uvs = new Float32Array(pos.count * 2);
    g.setAttribute('uv', new Float32BufferAttribute(uvs, 2));
  }
  return g;
}

function alignFromY(dir: Vector3): Matrix4 {
  const d = dir.clone();
  if (d.lengthSq() < 1e-8) {
    return new Matrix4();
  }
  d.normalize();
  const q = new Quaternion().setFromUnitVectors(new Vector3(0, 1, 0), d);
  return new Matrix4().makeRotationFromQuaternion(q);
}

function translated(geo: BufferGeometry, x: number, y: number, z: number, rot?: Matrix4): BufferGeometry {
  const m = new Matrix4().makeTranslation(x, y, z);
  if (rot) m.multiply(rot);
  return normalizeGeometry(geo, m);
}

/**
 * Generates strict two-half rigid overlapping joint hardware for all 8 styles in `parabot-joints/1`.
 *
 * Geometry is generated in local socket space centered at `[0, 0, 0]`, oriented so `+Y` points
 * along `outwardAxis` (from parent socket toward child limb):
 * - `proximal[]` binds 100% rigidly to the parent bone and stays with the stump on detach.
 * - `distal[]` binds 100% rigidly to the child bone, nests inside the proximal collar with deliberate
 *   overlap so zero cracks appear during rotation, and detaches cleanly with the child limb.
 */
export function buildTwoHalfJointGeometry(
  styleId: ParabotJointStyleId,
  radiusM: number | undefined,
  outwardAxis: Vector3,
): TwoHalfJointGeometry {
  const spec = getJointStyleSpec(styleId);
  const r = Math.max(0.014, radiusM ?? spec.defaultRadiusM);
  const ov = spec.overlapRatio;
  const rotToAxis = alignFromY(outwardAxis);
  const proxZone = spec.proximalHalf.materialZone;
  const distZone = spec.distalHalf.materialZone;

  const proxRaw: ZonedGeometryChunk[] = [];
  const distRaw: ZonedGeometryChunk[] = [];

  const addProx = (geo: BufferGeometry, zone: ParabotMaterialZoneId = proxZone) => {
    proxRaw.push({ geometry: normalizeGeometry(geo, rotToAxis), zone });
    geo.dispose();
  };
  const addDist = (geo: BufferGeometry, zone: ParabotMaterialZoneId = distZone) => {
    distRaw.push({ geometry: normalizeGeometry(geo, rotToAxis), zone });
    geo.dispose();
  };

  switch (styleId) {
    case 'ball-gimbal': {
      // Parent retention cup collar sitting around y in [-0.65r, +0.25r]
      const cup = new CylinderGeometry(r * 1.18, r * 1.05, r * 0.9, 10);
      addProx(translated(cup, 0, -r * 0.2, 0));
      const lip = new TorusGeometry(r * 1.06, r * 0.16, 6, 10);
      addProx(translated(lip, 0, r * 0.22, 0, new Matrix4().makeRotationX(Math.PI / 2)));

      // Child spherical gimbal bearing centered right at socket pivot + short stem
      const ball = new SphereGeometry(r * 0.92, 10, 8);
      addDist(ball);
      const stem = new CylinderGeometry(r * 0.56, r * 0.68, r * (0.9 + ov), 8);
      addDist(translated(stem, 0, r * 0.55, 0));
      break;
    }

    case 'clevis-hinge': {
      // Parent dual-ear clevis U-bracket
      const base = buildBevelBox({ size: [r * 2.1, r * 0.65, r * 1.45], bevel: r * 0.12, segments: 1 });
      addProx(translated(base, 0, -r * 0.6, 0));
      const earL = buildBevelBox({ size: [r * 0.42, r * 1.15, r * 1.25], bevel: r * 0.08, segments: 1 });
      addProx(translated(earL, r * 0.82, -r * 0.08, 0));
      const earR = buildBevelBox({ size: [r * 0.42, r * 1.15, r * 1.25], bevel: r * 0.08, segments: 1 });
      addProx(translated(earR, -r * 0.82, -r * 0.08, 0));

      // Child rotating hinge barrel & pin seated between the ears
      const barrel = new CylinderGeometry(r * 0.72, r * 0.72, r * 1.18, 10);
      addDist(translated(barrel, 0, 0, 0, new Matrix4().makeRotationZ(Math.PI / 2)));
      const yoke = buildBevelBox({ size: [r * 1.1, r * (0.85 + ov * 0.5), r * 1.05], bevel: r * 0.1, segments: 1 });
      addDist(translated(yoke, 0, r * 0.45, 0));
      break;
    }

    case 'hydraulic-piston': {
      // Parent outer housing collar + offset hydraulic cylinder sleeve
      const collar = buildBevelBox({ size: [r * 2.0, r * 0.75, r * 1.5], bevel: r * 0.12, segments: 1 });
      addProx(translated(collar, 0, -r * 0.52, 0));
      const outerTube = new CylinderGeometry(r * 0.46, r * 0.46, r * 1.55, 8);
      addProx(translated(outerTube, 0, -r * 0.45, -r * 0.75));

      // Child pivot knuckle + inner overlapping plunger rod (strictly 1-bone rigid!)
      const knuckle = new CylinderGeometry(r * 0.75, r * 0.75, r * 1.35, 10);
      addDist(translated(knuckle, 0, 0, 0, new Matrix4().makeRotationZ(Math.PI / 2)));
      const rod = new CylinderGeometry(r * 0.28, r * 0.28, r * (1.35 + ov), 8);
      addDist(translated(rod, 0, r * 0.3, -r * 0.75));
      break;
    }

    case 'corrugated-sleeve': {
      // Parent flanged outer cup
      const flange = new CylinderGeometry(r * 1.2, r * 1.05, r * 0.75, 10);
      addProx(translated(flange, 0, -r * 0.35, 0));

      // Child nested rigid overlapping spherical bellows rings (zero skin stretch!)
      for (let i = 0; i < 3; i++) {
        const yOff = -r * 0.15 + i * r * 0.36;
        const ring = new TorusGeometry(r * (0.94 - i * 0.05), r * 0.2, 6, 10);
        addDist(translated(ring, 0, yOff, 0, new Matrix4().makeRotationX(Math.PI / 2)));
      }
      const core = new SphereGeometry(r * 0.82, 8, 6);
      addDist(core);
      break;
    }

    case 'turret-ring': {
      // Parent geared azimuth base ring
      const baseRing = new CylinderGeometry(r * 1.22, r * 1.28, r * 0.48, 12);
      addProx(translated(baseRing, 0, -r * 0.24, 0));
      const race = new TorusGeometry(r * 1.08, r * 0.14, 6, 12);
      addProx(translated(race, 0, 0, 0, new Matrix4().makeRotationX(Math.PI / 2)));

      // Child rotating turret collar
      const turret = new CylinderGeometry(r * 1.0, r * 1.12, r * 0.56, 12);
      addDist(translated(turret, 0, r * 0.22, 0));
      break;
    }

    case 'chitin-overlap-collar': {
      // Parent flared dorsal chitin collar
      const flared = new CylinderGeometry(r * 1.26, r * 0.96, r * 0.82, 10);
      addProx(translated(flared, 0, -r * 0.22, 0));
      const hood = buildCarapaceShell({
        length: r * 1.5,
        width: r * 2.1,
        domeHeight: r * 0.55,
        thickness: r * 0.18,
        segmentsU: 6,
        segmentsV: 6,
      });
      addProx(translated(hood, 0, -r * 0.25, r * 0.55, new Matrix4().makeRotationX(Math.PI / 2)));

      // Child beveled inner condyle cuff rotating smoothly inside the flared collar
      const ball = new SphereGeometry(r * 0.88, 10, 8);
      addDist(ball);
      const cuff = new CylinderGeometry(r * 0.82, r * 0.95, r * (0.85 + ov * 0.4), 10);
      addDist(translated(cuff, 0, r * 0.42, 0));
      break;
    }

    case 'segmented-membrane-bellows': {
      // Parent dark arthrodial socket rim
      const cup = new CylinderGeometry(r * 1.18, r * 0.95, r * 0.72, 10);
      addProx(translated(cup, 0, -r * 0.28, 0));

      // Child overlapping rigid spherical membrane rings (zero smooth-skin stretching)
      const ball = new SphereGeometry(r * 0.88, 8, 6);
      addDist(ball);
      const ringA = new TorusGeometry(r * 0.92, r * 0.18, 6, 10);
      addDist(translated(ringA, 0, -r * 0.06, 0, new Matrix4().makeRotationX(Math.PI / 2)));
      const ringB = new TorusGeometry(r * 0.86, r * 0.18, 6, 10);
      addDist(translated(ringB, 0, r * 0.28, 0, new Matrix4().makeRotationX(Math.PI / 2)));
      break;
    }

    case 'socket-condyle': {
      // Parent concave condyle socket housing
      const socket = new CylinderGeometry(r * 1.16, r * 0.96, r * 0.76, 10);
      addProx(translated(socket, 0, -r * 0.28, 0));

      // Child spherical condyle head + tapered neck
      const condyle = new SphereGeometry(r * 0.88, 10, 8);
      addDist(condyle);
      const neck = new CylinderGeometry(r * 0.62, r * 0.78, r * 0.7, 8);
      addDist(translated(neck, 0, r * 0.42, 0));
      break;
    }
  }

  return { proximal: proxRaw, distal: distRaw };
}

/**
 * Generates strictly non-gore recessed interior stump cap geometry seated inside the parent socket
 * envelope (`recessedDepthM > 0`) along `-outwardAxis` so zero poke-through occurs when intact.
 *
 * Emissive accents on `sparking-hydraulic-port` and `luminescent-chitin-vent` are placed in the
 * emissive bucket (`emissiveOptics` / `emissiveAccents`) while opaque housings use `stumpInterior`.
 */
export function buildStumpCapGeometry(
  style: ParabotStumpStyle,
  radiusM: number,
  recessedDepthM: number,
  outwardAxis: Vector3,
): ZonedGeometryChunk[] {
  const r = Math.max(0.014, radiusM * 0.82);
  const recess = Math.max(0.005, recessedDepthM);
  const rotToAxis = alignFromY(outwardAxis);
  const out: ZonedGeometryChunk[] = [];

  const addChunk = (geo: BufferGeometry, zone: ParabotMaterialZoneId) => {
    out.push({ geometry: normalizeGeometry(geo, rotToAxis), zone });
    geo.dispose();
  };

  // Backing plug sits strictly recessed inside parent socket at y = -recess
  const plate = new CylinderGeometry(r, r * 0.92, Math.max(0.012, recess * 0.7), 10);
  addChunk(translated(plate, 0, -recess - Math.max(0.006, recess * 0.35), 0), 'stumpInterior');

  switch (style) {
    case 'sheared-conduit-servo': {
      // 3 sheared non-gore metal conduit stubs recessed inside socket
      for (let i = 0; i < 3; i++) {
        const a = (i / 3) * Math.PI * 2;
        const stub = new CylinderGeometry(r * 0.16, r * 0.18, recess * 0.55, 6);
        addChunk(
          translated(stub, Math.cos(a) * r * 0.42, -recess * 0.82, Math.sin(a) * r * 0.42),
          'frameJoints',
        );
      }
      break;
    }

    case 'sparking-hydraulic-port': {
      // Opaque recessed port ring + glowing plasma/spark core inside the recess
      const port = new CylinderGeometry(r * 0.55, r * 0.62, recess * 0.45, 8);
      addChunk(translated(port, 0, -recess * 0.85, 0), 'frameJoints');
      const sparkCore = new CylinderGeometry(r * 0.34, r * 0.34, recess * 0.32, 8);
      addChunk(translated(sparkCore, 0, -recess * 0.78, 0), 'emissiveOptics');
      break;
    }

    case 'sealed-chitin-cup': {
      // Dry matte sealed inner exocuticle dish (strictly non-gore)
      const rim = new TorusGeometry(r * 0.76, r * 0.14, 6, 10);
      addChunk(
        translated(rim, 0, -recess * 0.92, 0, new Matrix4().makeRotationX(Math.PI / 2)),
        'stumpInterior',
      );
      break;
    }

    case 'luminescent-chitin-vent': {
      // Dry chitin ring + recessed glowing bioluminescent vent core
      const rim = new TorusGeometry(r * 0.76, r * 0.14, 6, 10);
      addChunk(
        translated(rim, 0, -recess * 0.92, 0, new Matrix4().makeRotationX(Math.PI / 2)),
        'stumpInterior',
      );
      const vent = new SphereGeometry(r * 0.42, 8, 6);
      addChunk(translated(vent, 0, -recess * 0.95, 0), 'emissiveAccents');
      break;
    }
  }

  return out;
}
