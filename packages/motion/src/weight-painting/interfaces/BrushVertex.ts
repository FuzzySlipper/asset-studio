// Adapted from Mesh2Motion (MIT License, Copyright (c) 2025 Scott Petrovic)

/** One vertex touched by a brush, with the brush falloff at that vertex. */
export interface BrushVertex {
  vertex_index: number
  falloff: number
}
