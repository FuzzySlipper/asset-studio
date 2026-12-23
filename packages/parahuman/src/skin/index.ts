export { faceLayerLookup } from './face-layout';
/**
 * Rule-based skin: paints a parahuman body's skin texture from its sliders, a seed and a style
 * instead of transferring it from art. See `docs/pipelines/skin-base.md`.
 */
export {
  anatomyFields,
  ambientOcclusion,
  FIELD_NAMES,
  PAINT_ARM_ANGLE_DEG,
  SCALED_FIELDS,
  type AnatomyFields,
  type AnatomyOptions,
  type FieldName,
  type FieldScales,
} from './fields';
export { liftFromPackedAtlas, placeInPackedAtlas, skinAtlas, skinUvBounds, type AtlasPlacement, type SkinAtlas } from './atlas';
export { DEFAULT_SKIN_STYLE, muscleDefinition, retoneStyle, validateSkinStyle, type Rgb, type SkinStyle } from './style';
export { measureStyle, paintSkin, type PaintedSkin, type PaintSkinOptions, type Underwear } from './paint';
export { decodeLineSet, DEFAULT_LINE_SET_FILE, encodeLineSet, liftLineSet, LINE_NEUTRAL, LINE_RANGE, type LiftOptions, type SkinLineSet } from './lines';
export { decodePng, encodePng, toRgb, type RasterImage } from './png';
export { blendArtOverSkin, placeSkinInExportAtlas, skinPlacement, type ExportPartRange, type ExportSkinTexture } from './export-atlas';
export { matchStyleToArt, TONE_BODY_PAINTED, TONE_GAMMA_RANGE, type ToneMatch, type ToneMatchResult } from './tone';
