// Adapted from Mesh2Motion (MIT License, Copyright (c) 2025 Scott Petrovic)

import { type Quaternion } from 'three'

export interface BoneRestRotation {
  name: string
  rest_quaternion: Quaternion
}
