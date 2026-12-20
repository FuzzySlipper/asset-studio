/**
 * Zero-server Three.js 3D gizmo overlay for `asset-studio.weapon-rig/1` landmarks and moving parts.
 *
 * Parent `gizmo.group` directly to any weapon `Object3D` so every indicator tracks live poses,
 * scrubbing, interactive FPS Lab edits, and headless 4-angle proof renders:
 * - Amber-red rail + chevron arrows: `cuttingEdge` (shows exact leading-edge cut direction!)
 * - Cyan aim arrow + reticle: `muzzle` / `aim`
 * - White sight line: `sights` (`rear -> front`)
 * - Green collar + axis: `primaryGrip`
 * - Blue U-cradle / wrap collar + normal: `offHand`
 * - Yellow pin + pull arrow: `trigger`
 * - Magenta pin + insert/eject arrow: `magWell`, `breech`, `loadingGate`, `ejectPort`, `reload`
 * - Teal pad + normal: `buttstock`
 * - Orange slide rails / hinge-bend arcs + live phase marker: `movingParts` & `coupledParts`
 */
import {
  BufferGeometry,
  ConeGeometry,
  CylinderGeometry,
  Float32BufferAttribute,
  Group,
  Line,
  LineBasicMaterial,
  Mesh,
  MeshBasicMaterial,
  Quaternion,
  SphereGeometry,
  TorusGeometry,
  Vector3,
} from 'three';
import {
  evaluateMovingPartDelta,
  resolveWeaponParts,
  type WeaponMetadataSpec,
  type WeaponPartAnchor,
  type WeaponRigMovingPart,
  type WeaponRigSpec,
} from './weapon-rig.js';

export interface WeaponGizmoLegendItem {
  key: string;
  label: string;
  color: string;
}

export const WEAPON_GIZMO_LEGEND: readonly WeaponGizmoLegendItem[] = [
  { key: 'cuttingEdge', label: 'Cutting Edge', color: '#ff4d2e' },
  { key: 'muzzle', label: 'Muzzle / Aim', color: '#22d3ee' },
  { key: 'primaryGrip', label: 'Primary Grip', color: '#22c55e' },
  { key: 'offHand', label: 'Off-Hand Rest', color: '#38bdf8' },
  { key: 'trigger', label: 'Trigger', color: '#facc15' },
  { key: 'reload', label: 'Reload / Mag / Breech', color: '#e879f9' },
  { key: 'movingParts', label: 'Moving Parts', color: '#fb923c' },
  { key: 'sights', label: 'Sights', color: '#f8fafc' },
];

export interface WeaponRigGizmoOptions {
  /** Render through weapon meshes so internal triggers/pivots stay visible (default `true`). */
  xray?: boolean;
  /** Uniform scale multiplier for arrow/marker dimensions (default `1.0`). */
  scale?: number;
  /** Optional filter of categories to show. */
  show?: {
    cuttingEdge?: boolean;
    aim?: boolean;
    grips?: boolean;
    anchors?: boolean;
    movingParts?: boolean;
    sights?: boolean;
  };
}

const UP_Y = new Vector3(0, 1, 0);

function orientYTo(dir: Vector3): Quaternion {
  const n = dir.clone();
  if (n.lengthSq() < 1e-8) return new Quaternion();
  n.normalize();
  return new Quaternion().setFromUnitVectors(UP_Y, n);
}

function makeMat(hex: number, xray: boolean, opacity = 0.94): MeshBasicMaterial {
  return new MeshBasicMaterial({
    color: hex,
    transparent: opacity < 0.99 || xray,
    opacity,
    depthTest: !xray,
    depthWrite: !xray,
  });
}

function makeLineMat(hex: number, xray: boolean, opacity = 0.94): LineBasicMaterial {
  return new LineBasicMaterial({
    color: hex,
    transparent: opacity < 0.99 || xray,
    opacity,
    depthTest: !xray,
    depthWrite: !xray,
  });
}

function addArrow(
  parent: Group,
  origin: Vector3,
  dir: Vector3,
  length: number,
  radius: number,
  color: number,
  xray: boolean,
  renderOrder = 950,
): void {
  const d = dir.clone();
  if (d.lengthSq() < 1e-8 || length < 1e-4) return;
  d.normalize();
  const headLen = Math.min(length * 0.36, Math.max(radius * 4.5, 0.014));
  const shaftLen = Math.max(0.002, length - headLen);
  const mat = makeMat(color, xray);
  const q = orientYTo(d);

  const shaft = new Mesh(new CylinderGeometry(radius, radius, shaftLen, 8), mat);
  shaft.position.copy(origin).addScaledVector(d, shaftLen * 0.5);
  shaft.quaternion.copy(q);
  shaft.renderOrder = renderOrder;
  parent.add(shaft);

  const head = new Mesh(new ConeGeometry(radius * 2.4, headLen, 10), mat);
  head.position.copy(origin).addScaledVector(d, shaftLen + headLen * 0.5);
  head.quaternion.copy(q);
  head.renderOrder = renderOrder;
  parent.add(head);
}

function addTubeSegment(
  parent: Group,
  a: Vector3,
  b: Vector3,
  radius: number,
  color: number,
  xray: boolean,
  renderOrder = 950,
): void {
  const diff = b.clone().sub(a);
  const len = diff.length();
  if (len < 1e-5) return;
  const mat = makeMat(color, xray);
  const mesh = new Mesh(new CylinderGeometry(radius, radius, len, 8), mat);
  mesh.position.copy(a).lerp(b, 0.5);
  mesh.quaternion.copy(orientYTo(diff));
  mesh.renderOrder = renderOrder;
  parent.add(mesh);
}

function addRing(
  parent: Group,
  center: Vector3,
  normalAxis: Vector3,
  radius: number,
  tube: number,
  color: number,
  xray: boolean,
  arcRad = Math.PI * 2,
  renderOrder = 950,
): void {
  const mat = makeMat(color, xray);
  const torus = new Mesh(new TorusGeometry(radius, tube, 8, 24, arcRad), mat);
  torus.position.copy(center);
  const n = normalAxis.clone();
  if (n.lengthSq() > 1e-8) {
    n.normalize();
    torus.quaternion.setFromUnitVectors(new Vector3(0, 0, 1), n);
  }
  torus.renderOrder = renderOrder;
  parent.add(torus);
}

function addPin(
  parent: Group,
  anchor: WeaponPartAnchor,
  color: number,
  scale: number,
  xray: boolean,
  arrowLen = 0.055,
): void {
  const pt = new Vector3(...anchor.point);
  const mat = makeMat(color, xray);
  const sph = new Mesh(new SphereGeometry(0.0065 * scale, 10, 10), mat);
  sph.position.copy(pt);
  sph.renderOrder = 955;
  parent.add(sph);
  if (anchor.dir) {
    addArrow(parent, pt, new Vector3(...anchor.dir), arrowLen * scale, 0.002 * scale, color, xray, 955);
  }
}

function addArcCurve(
  parent: Group,
  pivot: Vector3,
  axis: Vector3,
  refRadial: Vector3,
  minDeg: number,
  maxDeg: number,
  radius: number,
  color: number,
  xray: boolean,
): void {
  const ax = axis.clone().normalize();
  const r0 = refRadial.clone().addScaledVector(ax, -refRadial.dot(ax));
  if (r0.lengthSq() < 1e-6) {
    const fb = Math.abs(ax.y) < 0.9 ? new Vector3(0, 1, 0) : new Vector3(0, 0, 1);
    r0.copy(fb).addScaledVector(ax, -fb.dot(ax));
  }
  r0.normalize().multiplyScalar(radius);

  const steps = 18;
  const pts: number[] = [];
  for (let i = 0; i <= steps; i++) {
    const deg = minDeg + ((maxDeg - minDeg) * i) / steps;
    const q = new Quaternion().setFromAxisAngle(ax, (deg * Math.PI) / 180);
    const p = pivot.clone().add(r0.clone().applyQuaternion(q));
    pts.push(p.x, p.y, p.z);
  }
  const geo = new BufferGeometry();
  geo.setAttribute('position', new Float32BufferAttribute(pts, 3));
  const line = new Line(geo, makeLineMat(color, xray));
  line.renderOrder = 955;
  parent.add(line);
}

function disposeGroupChildren(group: Group): void {
  while (group.children.length > 0) {
    const ch = group.children[0]!;
    group.remove(ch);
    ch.traverse((o) => {
      const mesh = o as Mesh;
      if (mesh.geometry) mesh.geometry.dispose();
      const mat = mesh.material;
      if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
      else if (mat) mat.dispose();
    });
  }
}

export interface WeaponRigGizmoHandle {
  /** Three.js `Group` to parent onto the weapon `Object3D`. */
  group: Group;
  /** Rebuilds the gizmo geometry for an updated `WeaponRigSpec` or moving-part `phases`. */
  update: (
    rig: Partial<WeaponRigSpec> | WeaponMetadataSpec | null | undefined,
    phases?: Record<string, number>,
  ) => void;
  /** Frees all geometries and materials and detaches from parent. */
  dispose: () => void;
}

/**
 * Creates a reusable 3D `WeaponRigGizmoHandle` that visualizes cutting edges, muzzle/sight lines,
 * primary & off-hand grip zones, trigger/reload anchors, and articulated moving-part tracks.
 */
export function createWeaponRigGizmo(
  initialRig?: Partial<WeaponRigSpec> | WeaponMetadataSpec | null,
  options: WeaponRigGizmoOptions = {},
): WeaponRigGizmoHandle {
  const group = new Group();
  group.name = '__weapon_rig_gizmo__';
  const xray = options.xray ?? true;
  const sc = options.scale ?? 1.0;
  const show = {
    cuttingEdge: options.show?.cuttingEdge ?? true,
    aim: options.show?.aim ?? true,
    grips: options.show?.grips ?? true,
    anchors: options.show?.anchors ?? true,
    movingParts: options.show?.movingParts ?? true,
    sights: options.show?.sights ?? true,
  };

  const renderMovingPart = (
    part: WeaponRigMovingPart,
    phase: number,
  ) => {
    const color = 0xfb923c; // orange
    const delta = evaluateMovingPartDelta(part, phase);
    const axis = new Vector3(...(part.axis ?? [0, 0, -1])).normalize();
    const lo = part.range?.[0] ?? 0;
    const hi = part.range?.[1] ?? (delta.isRotational ? 45 : 0.1);
    const basePt = new Vector3(...(part.gripPoint ?? part.pivot ?? [0, 0, 0]));

    if (delta.isRotational) {
      const piv = new Vector3(...(part.pivot ?? part.gripPoint ?? [0, 0, 0]));
      const pSph = new Mesh(new SphereGeometry(0.006 * sc, 10, 10), makeMat(color, xray));
      pSph.position.copy(piv);
      pSph.renderOrder = 960;
      group.add(pSph);
      // Axis rod through pivot
      addTubeSegment(
        group,
        piv.clone().addScaledVector(axis, -0.025 * sc),
        piv.clone().addScaledVector(axis, 0.025 * sc),
        0.0018 * sc,
        color,
        xray,
      );
      const refRad = basePt.clone().sub(piv);
      const arcR = refRad.length() > 0.015 ? Math.min(0.12, refRad.length()) : 0.048 * sc;
      const radialDir = refRad.length() > 0.01 ? refRad.clone().normalize() : new Vector3(0, 0, 1);
      addArcCurve(group, piv, axis, radialDir, lo, hi, arcR, color, xray);
      // Current-phase needle
      const curDir = radialDir.clone().applyQuaternion(delta.rotation);
      const curEnd = piv.clone().addScaledVector(curDir, arcR);
      addArrow(group, piv, curDir, arcR, 0.002 * sc, 0xfef08a, xray, 962);
      const curDot = new Mesh(new SphereGeometry(0.0055 * sc, 8, 8), makeMat(0xfef08a, xray));
      curDot.position.copy(curEnd);
      curDot.renderOrder = 964;
      group.add(curDot);
    } else {
      const startPt = basePt.clone().addScaledVector(axis, lo);
      const endPt = basePt.clone().addScaledVector(axis, hi);
      addTubeSegment(group, startPt, endPt, 0.0022 * sc, color, xray, 958);
      // Min/max endcap beads
      for (const ep of [startPt, endPt]) {
        const cap = new Mesh(new SphereGeometry(0.0045 * sc, 8, 8), makeMat(color, xray));
        cap.position.copy(ep);
        cap.renderOrder = 960;
        group.add(cap);
      }
      // Direction arrow from min toward max
      const travel = endPt.clone().sub(startPt);
      if (travel.length() > 0.01) {
        addArrow(group, startPt, travel, travel.length(), 0.002 * sc, color, xray, 959);
      }
      // Glowing live phase bead showing current moving-part grip position
      const livePt = basePt.clone().add(delta.translation);
      const liveSph = new Mesh(new SphereGeometry(0.0072 * sc, 10, 10), makeMat(0xfef08a, xray));
      liveSph.position.copy(livePt);
      liveSph.renderOrder = 965;
      group.add(liveSph);
    }

    if (part.coupledParts) {
      for (const cp of part.coupledParts) {
        renderMovingPart(
          {
            node: cp.node,
            kind: cp.kind,
            pivot: cp.pivot,
            axis: cp.axis,
            range: cp.range,
          },
          phase * (cp.scale ?? 1),
        );
      }
    }
  };

  const update = (
    rig: Partial<WeaponRigSpec> | WeaponMetadataSpec | null | undefined,
    phases: Record<string, number> = {},
  ) => {
    disposeGroupChildren(group);
    if (!rig) return;
    const parts = resolveWeaponParts(rig);

    // 1. Cutting Edge & Back Edge (amber-red rail + prominent leading-edge arrows)
    if (show.cuttingEdge && parts.cuttingEdge) {
      const ce = parts.cuttingEdge;
      const edgeDir = new Vector3(...ce.dir).normalize();
      const mid = new Vector3(...ce.point);
      const cColor = 0xff4d2e;
      if (ce.start && ce.end) {
        const sV = new Vector3(...ce.start);
        const eV = new Vector3(...ce.end);
        addTubeSegment(group, sV, eV, 0.0038 * sc, cColor, xray, 965);
        // 3 leading-edge chevrons along the blade edge so cut facing is unmistakable!
        for (const frac of [0.2, 0.5, 0.8]) {
          const p = sV.clone().lerp(eV, frac);
          addArrow(group, p, edgeDir, 0.075 * sc, 0.0028 * sc, cColor, xray, 966);
        }
      } else {
        const sph = new Mesh(new SphereGeometry(0.007 * sc, 10, 10), makeMat(cColor, xray));
        sph.position.copy(mid);
        sph.renderOrder = 965;
        group.add(sph);
        addArrow(group, mid, edgeDir, 0.085 * sc, 0.003 * sc, cColor, xray, 966);
      }
      if (ce.doubleEdged) {
        addArrow(group, mid, edgeDir.clone().negate(), 0.055 * sc, 0.002 * sc, 0xff9c40, xray, 964);
      }
      if (ce.planeNormal) {
        const pn = new Vector3(...ce.planeNormal).normalize();
        addTubeSegment(
          group,
          mid.clone().addScaledVector(pn, -0.028 * sc),
          mid.clone().addScaledVector(pn, 0.028 * sc),
          0.0014 * sc,
          0xfca5a5,
          xray,
          960,
        );
      }
    }
    if (show.cuttingEdge && parts.backEdge) {
      const be = parts.backEdge;
      addArrow(group, new Vector3(...be.point), new Vector3(...be.dir), 0.055 * sc, 0.002 * sc, 0xff9c40, xray, 962);
    }

    // 2. Muzzle / Aim Frame (cyan shaft + muzzle reticle ring)
    if (show.aim) {
      if (parts.muzzle) {
        const mPt = new Vector3(...parts.muzzle.point);
        const mDir = new Vector3(...(parts.muzzle.dir ?? rig.aim?.axis ?? [0, 0, 1])).normalize();
        addArrow(group, mPt, mDir, 0.11 * sc, 0.0025 * sc, 0x22d3ee, xray, 960);
        addRing(group, mPt, mDir, 0.014 * sc, 0.0018 * sc, 0x22d3ee, xray, Math.PI * 2, 960);
        if (parts.muzzle.up) {
          addArrow(group, mPt, new Vector3(...parts.muzzle.up), 0.042 * sc, 0.0016 * sc, 0x67e8f9, xray, 958);
        }
      } else if (rig.aim) {
        const mPt = new Vector3(...rig.aim.muzzle);
        const mDir = new Vector3(...rig.aim.axis).normalize();
        addArrow(group, mPt, mDir, 0.09 * sc, 0.0022 * sc, 0x22d3ee, xray, 956);
      }
    }

    // 3. Iron Sights line (crisp white rear -> front)
    const sights = parts.sights ?? rig.sightLine;
    if (show.sights && sights) {
      const rV = new Vector3(...sights.rear);
      const fV = new Vector3(...sights.front);
      addTubeSegment(group, rV, fV, 0.0016 * sc, 0xf8fafc, xray, 958);
      for (const sp of [rV, fV]) {
        const bead = new Mesh(new SphereGeometry(0.004 * sc, 8, 8), makeMat(0xf8fafc, xray));
        bead.position.copy(sp);
        bead.renderOrder = 959;
        group.add(bead);
      }
    }

    // 4. Primary Grip (green collar + axis + facing) & Off-Hand Rest (blue cradle/wrap + palm normal)
    if (show.grips && parts.primaryGrip) {
      const pg = parts.primaryGrip;
      const c = new Vector3(...pg.point);
      const ax = new Vector3(...(pg.axis ?? rig.aim?.axis ?? [0, 1, 0])).normalize();
      const rad = Math.max(0.014, (pg.radiusM ?? 0.018) + 0.006) * sc;
      addRing(group, c, ax, rad, 0.0024 * sc, 0x22c55e, xray, Math.PI * 2, 958);
      addArrow(group, c, ax, 0.07 * sc, 0.0022 * sc, 0x22c55e, xray, 958);
      if (pg.facing) {
        addArrow(group, c, new Vector3(...pg.facing), 0.048 * sc, 0.0018 * sc, 0x86efac, xray, 958);
      }
    }
    if (show.grips && parts.offHand) {
      const oh = parts.offHand;
      const c = new Vector3(...oh.point);
      const surf = new Vector3(...(oh.surfacePoint ?? oh.point));
      const ax = new Vector3(...(oh.axis ?? rig.aim?.axis ?? [0, 0, 1])).normalize();
      const norm = new Vector3(...(oh.normal ?? [0, -1, 0])).normalize();
      const rad = Math.max(0.016, (oh.halfWidthM ?? 0.022) + 0.006) * sc;
      const arc = oh.mode === 'cradle' ? Math.PI * 1.15 : Math.PI * 2;
      addRing(group, c, ax, rad, 0.0024 * sc, 0x38bdf8, xray, arc, 958);
      const sDot = new Mesh(new SphereGeometry(0.0055 * sc, 10, 10), makeMat(0x38bdf8, xray));
      sDot.position.copy(surf);
      sDot.renderOrder = 960;
      group.add(sDot);
      addArrow(group, surf, norm, 0.055 * sc, 0.002 * sc, 0x38bdf8, xray, 960);
    }

    // 5. Semantic anchors: trigger, reload/magWell/breech/loadingGate/ejectPort, buttstock, tip, pommel, bow, custom
    if (show.anchors) {
      if (parts.trigger) addPin(group, parts.trigger, 0xfacc15, sc, xray, 0.045);
      if (parts.buttstock) addPin(group, parts.buttstock, 0x2dd4bf, sc, xray, 0.05);
      if (parts.magWell) addPin(group, parts.magWell, 0xe879f9, sc, xray, 0.065);
      if (parts.breech) addPin(group, parts.breech, 0xe879f9, sc, xray, 0.055);
      if (parts.loadingGate) addPin(group, parts.loadingGate, 0xe879f9, sc, xray, 0.055);
      if (parts.ejectPort) addPin(group, parts.ejectPort, 0xf472b6, sc, xray, 0.055);
      if (parts.reload) addPin(group, parts.reload, 0xe879f9, sc, xray, 0.06);
      if (parts.tip) addPin(group, parts.tip, 0x38bdf8, sc, xray, 0.05);
      if (parts.pommel) addPin(group, parts.pommel, 0x94a3b8, sc, xray, 0.04);
      if (parts.bowRest) addPin(group, parts.bowRest, 0xa3e635, sc, xray, 0.06);
      if (parts.bowString) {
        const bs = parts.bowString;
        const pRest = new Vector3(...bs.point);
        const drawDir = new Vector3(...bs.drawAxis).normalize();
        const phase = phases.bowString ?? phases.bowstring ?? 0;
        const pDraw = pRest.clone().addScaledVector(drawDir, bs.maxDrawM * Math.max(0.05, phase));
        addArrow(group, pRest, drawDir, bs.maxDrawM, 0.0022 * sc, 0xa3e635, xray, 960);
        if (bs.upperTip && bs.lowerTip) {
          const uT = new Vector3(...bs.upperTip);
          const lT = new Vector3(...bs.lowerTip);
          addTubeSegment(group, uT, pDraw, 0.0018 * sc, 0xa3e635, xray, 960);
          addTubeSegment(group, lT, pDraw, 0.0018 * sc, 0xa3e635, xray, 960);
        }
      }
      if (parts.custom) {
        for (const anchor of Object.values(parts.custom)) {
          addPin(group, anchor, 0xc084fc, sc, xray, 0.05);
        }
      }
    }

    // 6. Articulated Moving Parts (orange tracks / hinge-bend arcs + glowing live phase dot)
    if (show.movingParts && rig.movingParts) {
      for (const [key, mp] of Object.entries(rig.movingParts)) {
        const phase = phases[key] ?? mp.rest ?? 0;
        renderMovingPart(mp, phase);
      }
    }
  };

  if (initialRig) {
    update(initialRig);
  }

  return {
    group,
    update,
    dispose: () => {
      disposeGroupChildren(group);
      group.removeFromParent();
    },
  };
}
