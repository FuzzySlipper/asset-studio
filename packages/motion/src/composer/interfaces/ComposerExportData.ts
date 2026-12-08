// Adapted from Mesh2Motion (MIT License, Copyright (c) 2025 Scott Petrovic)

import { type AnimationClip, type SkinnedMesh } from 'three'

export interface ComposerExportData {
  clip: AnimationClip
  skinned_meshes: SkinnedMesh[]
}
