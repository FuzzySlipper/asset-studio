// Adapted from Mesh2Motion (MIT License, Copyright (c) 2025 Scott Petrovic)

// Setup a standard definition of what a Humanoid is. The rig
// allows to work with different skeletons with various joint
// naming convention. This makes it easier to build a system

import { type Joint } from './Joint'
import { Pose } from './Pose'
import { RigItem } from './RigItem'
import Vec3 from './Vec3'

import type * as THREE from 'three'

// that speaks a single language of whats what.
export class Rig {
  public readonly skel: THREE.Skeleton

  /**
   * The T-Pose of the rig, representing the default pose of the skeleton
   * Initially set by passing in the base skeleton data
   */
  public readonly tpose: Pose
  public readonly chains: Record<string, RigItem[]> = {}
  public scalar: number = 1.0

  constructor (skel: THREE.Skeleton) {
    this.skel = skel
    this.tpose = new Pose(skel)
    // this.tpose.debug();
  }

  private computeHandAxes (cfg: Record<string, string[]>, side: 'L' | 'R'): { knuckle: Vec3; palmNormal: Vec3 } {
    const fallbackKnuckle = new Vec3(0, 0, -1)
    const fallbackPalm = new Vec3(0, -1, 0)
    const idxName = cfg[`fingersIndex${side}`]?.find(Boolean)
    const pnkName = cfg[`fingersPinky${side}`]?.find(Boolean)
    const idx2Name = cfg[`fingersIndex${side}`]?.filter(Boolean)[1]
    const idxJ = idxName ? this.tpose.getJoint(idxName) : null
    const pnkJ = pnkName ? this.tpose.getJoint(pnkName) : null
    if (!idxJ || !pnkJ) {
      return { knuckle: fallbackKnuckle, palmNormal: fallbackPalm }
    }

    const kx = pnkJ.world.pos[0] - idxJ.world.pos[0]
    const ky = pnkJ.world.pos[1] - idxJ.world.pos[1]
    const kz = pnkJ.world.pos[2] - idxJ.world.pos[2]
    const kLen = Math.hypot(kx, ky, kz)
    const knuckle = kLen > 1e-4 ? new Vec3(kx / kLen, ky / kLen, kz / kLen) : fallbackKnuckle

    const idx2J = idx2Name ? this.tpose.getJoint(idx2Name) : null
    if (!idx2J) {
      return { knuckle, palmNormal: fallbackPalm }
    }
    const fx = idx2J.world.pos[0] - idxJ.world.pos[0]
    const fy = idx2J.world.pos[1] - idxJ.world.pos[1]
    const fz = idx2J.world.pos[2] - idxJ.world.pos[2]
    const fLen = Math.hypot(fx, fy, fz)
    if (fLen <= 1e-4) {
      return { knuckle, palmNormal: fallbackPalm }
    }
    const fDir = new Vec3(fx / fLen, fy / fLen, fz / fLen)
    // Left palm normal = knuckle x fingerDir; Right palm normal = fingerDir x knuckle
    // (both evaluate to (0, -1, 0) on a palm-down T-pose hand)
    const ax = side === 'L' ? knuckle[0] : fDir[0]
    const ay = side === 'L' ? knuckle[1] : fDir[1]
    const az = side === 'L' ? knuckle[2] : fDir[2]
    const bx = side === 'L' ? fDir[0] : knuckle[0]
    const by = side === 'L' ? fDir[1] : knuckle[1]
    const bz = side === 'L' ? fDir[2] : knuckle[2]
    const px = ay * bz - az * by
    const py = az * bx - ax * bz
    const pz = ax * by - ay * bx
    const pLen = Math.hypot(px, py, pz)
    const palmNormal = pLen > 1e-4 ? new Vec3(px / pLen, py / pLen, pz / pLen) : fallbackPalm
    return { knuckle, palmNormal }
  }

  fromConfig (cfg: Record<string, string[]>): this {
    const handL = this.computeHandAxes(cfg, 'L')
    const handR = this.computeHandAxes(cfg, 'R')

    for (const [k, chain_names] of Object.entries(cfg)) {
      if (chain_names.length === 0) {
        console.log('Error - Rig.fromConfig : No joint names for chain ', k)
        continue
      }

      // if all values in chain is empty, no point in building the rig item
      const all_values_empty = chain_names.every(name => name === '')
      if (all_values_empty) {
        continue
      }

      switch (k) {
        case 'pelvis' :
          this.buildItem(k, chain_names, new Vec3(0, 0, 1), new Vec3(0, 1, 0))
          this.buildRigScalar(k)
          break
        case 'spine' :
          // Align the upper-chest end to the rig's true thoracic axis (so backward-arched rest
          // spines like Mesh2Motion's -12.5 deg spine_03 don't transfer a constant forward hunch
          // onto upright/4-bone rigs like Parahuman MPFB2).
          this.buildSpineItem(k, chain_names, cfg.head?.[0])
          break
        case 'head' :
          this.buildItem(k, chain_names, new Vec3(0, 0, 1), new Vec3(0, 1, 0))
          break
        case 'armL' :
          // Align swing to the actual rest-pose limb direction (handles both T-pose and A-pose rigs)
          this.buildLimbItem(k, chain_names, new Vec3(1, 0, 0), new Vec3(0, 0, -1))
          break
        case 'armR' :
          this.buildLimbItem(k, chain_names, new Vec3(-1, 0, 0), new Vec3(0, 0, -1))
          break
        case 'legL' :
        case 'legR' :
          // Both Legs pointing down and twist in same direction
          // Swing: forward (Z+), Twist: down (Y-)
          this.buildItem(k, chain_names, new Vec3(0, 0, 1), new Vec3(0, -1, 0))
          break
        case 'fingersThumbL' :
          this.buildLimbItem(k, chain_names, new Vec3(0.5, 0, 0.866), handL.palmNormal)
          break
        case 'fingersIndexL' :
        case 'fingersMiddleL' :
        case 'fingersRingL' :
        case 'fingersPinkyL' :
          this.buildLimbItem(k, chain_names, new Vec3(1, 0, 0), handL.knuckle)
          break
        // Right hand fingers
        case 'fingersThumbR' :
          this.buildLimbItem(k, chain_names, new Vec3(-0.5, 0, 0.866), handR.palmNormal)
          break
        case 'fingersIndexR' :
        case 'fingersMiddleR' :
        case 'fingersRingR' :
        case 'fingersPinkyR' :
          this.buildLimbItem(k, chain_names, new Vec3(-1, 0, 0), handR.knuckle)
          break
      }
    }
    return this
  }

  // k = chain key like 'pelvis', 'armL', etc

  /**
   * Builds a rig item chain for a given key using the provided joint names, swing, and twist vectors.
   * @param k - The key representing the chain (e.g., 'pelvis', 'armL').
   * @param names - An array of joint names to be included in the chain.
   * @param swing - The swing vector for the joints in the chain.
   * @param twist - The twist vector for the joints in the chain.
   * @returns The current Rig instance for chaining.
   */
  /**
   * Builds a limb chain whose swing vector follows each bone's actual rest-pose
   * direction to the next bone in the chain (with Gram-Schmidt orthogonalized twist).
   * On T-pose rigs this reduces to (+-1, 0, 0); on A-pose rigs (MPFB2 Parahuman,
   * Viggle MetaHuman) it captures the true rest arm angle so T-pose <-> A-pose
   * retargeting does not double-rotate arms into the torso.
   */
  buildLimbItem (k: string, names: string[], fallback_swing: Vec3, nominal_twist: Vec3): this {
    const resolved: Joint[] = []
    for (const n of names) {
      const j = this.tpose.getJoint(n)
      if (j !== null) resolved.push(j)
    }

    const rig_items: RigItem[] = []
    let prev_swing = new Vec3(fallback_swing)

    for (let i = 0; i < resolved.length; i++) {
      const j = resolved[i]
      const next = resolved[i + 1]
      let swing_ws: Vec3

      if (next !== undefined) {
        const dx = next.world.pos[0] - j.world.pos[0]
        const dy = next.world.pos[1] - j.world.pos[1]
        const dz = next.world.pos[2] - j.world.pos[2]
        const len = Math.hypot(dx, dy, dz)
        if (len > 1e-4) {
          swing_ws = new Vec3(dx / len, dy / len, dz / len)
        } else {
          swing_ws = new Vec3(prev_swing)
        }
      } else {
        // End effector (e.g. hand): align with the forearm axis so wrist neutral matches A/T-pose
        swing_ws = new Vec3(prev_swing)
      }
      prev_swing = swing_ws

      // Gram-Schmidt orthogonalize nominal_twist against swing_ws
      const dot =
        nominal_twist[0] * swing_ws[0] +
        nominal_twist[1] * swing_ws[1] +
        nominal_twist[2] * swing_ws[2]
      let tx = nominal_twist[0] - dot * swing_ws[0]
      let ty = nominal_twist[1] - dot * swing_ws[1]
      let tz = nominal_twist[2] - dot * swing_ws[2]
      const tlen = Math.hypot(tx, ty, tz)
      const twist_ws =
        tlen > 1e-4
          ? new Vec3(tx / tlen, ty / tlen, tz / tlen)
          : new Vec3(nominal_twist)

      rig_items.push(new RigItem().fromJoint(j, swing_ws, twist_ws))
    }

    this.chains[k] = rig_items
    return this
  }

  /**
   * Builds the spine chain for `applyEndInterp`: lower spine anchors to world +Y, while the
   * upper-chest end tracks the rig's actual rest thoracic axis (spine_last -> neck on 3-bone
   * spines, or spine[n-2] -> spine[n-1] on 4+-bone spines where spine_last -> neck is the
   * forward cervical offset). Intermediate joints smoothly interpolate between the two.
   */
  buildSpineItem (k: string, names: string[], neckName?: string): this {
    const resolved: Joint[] = []
    for (const n of names) {
      const j = this.tpose.getJoint(n)
      if (j !== null) resolved.push(j)
    }
    if (resolved.length === 0) {
      this.chains[k] = []
      return this
    }

    const startSwing = new Vec3(0, 1, 0)
    let endSwing = new Vec3(0, 1, 0)
    const last = resolved[resolved.length - 1]
    const neck = neckName ? this.tpose.getJoint(neckName) : null

    if (resolved.length >= 4) {
      const prev = resolved[resolved.length - 2]
      const dx = last.world.pos[0] - prev.world.pos[0]
      const dy = last.world.pos[1] - prev.world.pos[1]
      const dz = last.world.pos[2] - prev.world.pos[2]
      const len = Math.hypot(dx, dy, dz)
      if (len > 1e-4) endSwing = new Vec3(dx / len, dy / len, dz / len)
    } else if (neck !== null) {
      const dx = neck.world.pos[0] - last.world.pos[0]
      const dy = neck.world.pos[1] - last.world.pos[1]
      const dz = neck.world.pos[2] - last.world.pos[2]
      const len = Math.hypot(dx, dy, dz)
      if (len > 1e-4) endSwing = new Vec3(dx / len, dy / len, dz / len)
    }

    const nominalTwist = new Vec3(0, 0, 1)
    const rig_items: RigItem[] = []
    const denom = Math.max(1, resolved.length - 1)
    for (let i = 0; i < resolved.length; i++) {
      const t = i / denom
      const sx = startSwing[0] * (1 - t) + endSwing[0] * t
      const sy = startSwing[1] * (1 - t) + endSwing[1] * t
      const sz = startSwing[2] * (1 - t) + endSwing[2] * t
      const slen = Math.hypot(sx, sy, sz) || 1
      const swing_ws = new Vec3(sx / slen, sy / slen, sz / slen)

      const dot = nominalTwist[0] * swing_ws[0] + nominalTwist[1] * swing_ws[1] + nominalTwist[2] * swing_ws[2]
      const tx = nominalTwist[0] - dot * swing_ws[0]
      const ty = nominalTwist[1] - dot * swing_ws[1]
      const tz = nominalTwist[2] - dot * swing_ws[2]
      const tlen = Math.hypot(tx, ty, tz)
      const twist_ws = tlen > 1e-4 ? new Vec3(tx / tlen, ty / tlen, tz / tlen) : new Vec3(nominalTwist)

      rig_items.push(new RigItem().fromJoint(resolved[i], swing_ws, twist_ws))
    }

    this.chains[k] = rig_items
    return this
  }

  buildItem (k: string, names: string[], swing: Vec3, twist: Vec3): this {
    const rig_items: RigItem[] = []
    let j

    for (const n of names) {
      j = this.tpose.getJoint(n)
      if (j === null) {
        // some bones won't be mapped, so they will just be empty placeholders
        // console.log('Error - Rig.buildLimb : Joint name not found in tpose, ', n)
        continue
      }

      rig_items.push(new RigItem().fromJoint(j, swing, twist))
    }

    this.chains[k] = rig_items
    return this
  }

  // This will only be used for the pelvis chain
  // it helps with calculations with hips where characters might have different heights
  private buildRigScalar (chain_key: string): this {
    const ch: RigItem[] = this.chains[chain_key]

    // the chain can come back empty when none of its configured joint names exist in
    // this skeleton. Keep the default scalar rather than throwing - the retarget will
    // be poor, but a badly mapped rig should not take the whole preview down
    if (ch === undefined || ch.length === 0) {
      console.warn(`Rig.buildRigScalar: chain "${chain_key}" resolved to no joints, keeping default scalar.`)
      return this
    }

    const j: Joint = this.tpose.joints[ch[0].idx]
    this.scalar = j.world.pos[1]
    return this
  }

  // debugSkelVectors (): void {
  //   // const bAry = this.skel.bones;
  //   const tran = new Transform()
  //   const v = new Vec3()

  //   for (const [chName, ch] of Object.entries(this.chains)) {
  //     for (const itm of ch) {
  //       getWorld(this.skel, itm.idx, tran)
  //       Debug.pnt.add(tran.pos, 0xffff00, 0.8)

  //       v.fromQuat(tran.rot, itm.swing).norm().scale(0.1).add(tran.pos)
  //       Debug.ln.add(tran.pos, v, 0xffff00)

  //       v.fromQuat(tran.rot, itm.twist).norm().scale(0.1).add(tran.pos)
  //       Debug.ln.add(tran.pos, v, 0xff00ff)
  //     }
  //   }
  // }

  // debugTPoseVectors (): void {
  //   // const bAry = this.skel.bones;
  //   const tran: Transform = new Transform()
  //   const v = new Vec3()

  //   for (const [chName, ch] of Object.entries(this.chains)) {
  //     for (const itm of ch) {
  //       this.tpose.getWorld(itm.idx, tran)
  //       // Debug.pnt.add(tran.pos, 0xffff00, 0.8)

  //       v.fromQuat(tran.rot, itm.swing).norm().scale(0.1).add(tran.pos)
  //       // Debug.ln.add(tran.pos, v, 0xffff00)

  //       v.fromQuat(tran.rot, itm.twist).norm().scale(0.1).add(tran.pos)
  //       // Debug.ln.add(tran.pos, v, 0xff00ff)
  //     }
  //   }
  // }
}
