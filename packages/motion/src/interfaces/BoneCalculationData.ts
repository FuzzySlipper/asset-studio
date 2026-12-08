// Adapted from Mesh2Motion (MIT License, Copyright (c) 2025 Scott Petrovic)

import { type Bone } from 'three';

export default class BoneCalculationData {
  public name = '';
  public bone_object: Bone;
  public has_child_bone = false;
  assigned_vertices: unknown;

  constructor(bone: Bone) {
    this.name = bone.name || '';
    this.bone_object = bone;
    this.has_child_bone = bone.children.length > 0;
  }
}
