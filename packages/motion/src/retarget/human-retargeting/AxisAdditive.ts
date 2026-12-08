// Adapted from Mesh2Motion (MIT License, Copyright (c) 2025 Scott Petrovic)

import Quat from './Quat.js';
import Transform from './Transform.js';
import Vec3 from './Vec3.js';
import type { Retargeter } from './Retargeter.js';

export class AxisAdditive {
  public chainName: string;
  public onAxis: string;
  public angle: number;

  constructor(chName: string, axis = 'y', rad = 0) {
    this.chainName = chName;
    this.onAxis = axis;
    this.angle = rad;
  }

  apply(rt: Retargeter): void {
    if (this.angle === 0) return;

    const ch = rt.tarRig.chains[this.chainName];
    if (!ch || ch.length === 0) return;
    const itm = ch[0];
    const ptran = rt.pose.getWorld(itm.pidx);
    const ctran = new Transform().fromMul(ptran, rt.pose.joints[itm.idx].local);

    const axis = new Vec3();
    switch (this.onAxis) {
      case 'y':
        axis.fromQuat(ctran.rot, itm.twist);
        break;
      default:
        console.warn('AxisAdditive - Axis not implemented:', this.onAxis);
        return;
    }

    const q = new Quat()
      .fromAxisAngle(axis, this.angle)
      .mul(ctran.rot)
      .pmulInvert(ptran.rot);

    rt.pose.setRot(itm.idx, q);
  }
}
