import {
  Color,
  DataTexture,
  LinearSRGBColorSpace,
  MeshStandardMaterial,
  NearestFilter,
  RGBAFormat,
  SRGBColorSpace,
  UnsignedByteType,
} from 'three';
import { getAllCanonicalZoneSpecs, getFamilySpec, getPalettePreset } from './data.js';
import type {
  ParabotDomain,
  ParabotFamilyId,
  ParabotMaterialZoneId,
  ParabotRecipe,
  ResolvedMaterialPalette,
  ResolvedMaterialZone,
} from './types.js';

export const PACKED_ZONE_LUT_WIDTH = 16;
export const PACKED_ZONE_LUT_HEIGHT = 1;

export const CANONICAL_ZONE_LUT_INDEX: Record<ParabotMaterialZoneId, number> = {
  primaryArmor: 0,
  secondaryTrim: 1,
  frameJoints: 2,
  stumpInterior: 3,
  dorsalChitin: 4,
  ventralPlates: 5,
  jointMembrane: 6,
  emissiveOptics: 8,
  emissiveAccents: 9,
};

export function isEmissiveZone(zone: ParabotMaterialZoneId): boolean {
  return zone === 'emissiveOptics' || zone === 'emissiveAccents';
}

export function lutUForZone(zone: ParabotMaterialZoneId): number {
  const idx = CANONICAL_ZONE_LUT_INDEX[zone] ?? 0;
  return (idx + 0.5) / PACKED_ZONE_LUT_WIDTH;
}

export function resolveMaterialPalette(
  familyId: ParabotFamilyId,
  finish?: ParabotRecipe['finish'],
): ResolvedMaterialPalette {
  const family = getFamilySpec(familyId);
  const domain: ParabotDomain = family.domain;
  const presetId = finish?.preset ?? family.defaultPalettePreset;
  const preset = presetId ? getPalettePreset(presetId) : undefined;
  const wear = Math.max(0, Math.min(1, finish?.wear ?? preset?.wear ?? 0.2));
  const canonicalSpecs = getAllCanonicalZoneSpecs();

  const zones = {} as Record<ParabotMaterialZoneId, ResolvedMaterialZone>;
  const allZoneIds = Object.keys(CANONICAL_ZONE_LUT_INDEX) as ParabotMaterialZoneId[];

  for (const zoneId of allZoneIds) {
    const spec = canonicalSpecs[zoneId];
    const presetOverride = preset?.zones?.[zoneId];
    const userOverride = finish?.zones?.[zoneId] as
      | {
          color?: string;
          roughness?: number;
          metalness?: number;
          emissive?: string;
          emissiveIntensity?: number;
        }
      | undefined;

    const bucket = isEmissiveZone(zoneId) ? 'emissive' : 'opaque';
    const baseRoughness = userOverride?.roughness ?? presetOverride?.roughness ?? spec.defaults.roughness;
    // Slight wear roughness boost on opaque surfaces without washing out specular highlights
    const wornRoughness =
      bucket === 'opaque' ? Math.max(0.05, Math.min(1.0, baseRoughness + wear * 0.14)) : baseRoughness;

    zones[zoneId] = {
      zone: zoneId,
      bucket,
      lutIndex: CANONICAL_ZONE_LUT_INDEX[zoneId],
      color: userOverride?.color ?? presetOverride?.color ?? spec.defaults.color,
      roughness: wornRoughness,
      metalness: Math.max(0, Math.min(1, userOverride?.metalness ?? presetOverride?.metalness ?? spec.defaults.metalness)),
      // Strictly zero emission on all opaque zones per contract!
      emissive:
        bucket === 'emissive'
          ? (userOverride?.emissive ?? presetOverride?.emissive ?? spec.defaults.emissive)
          : '#000000',
      emissiveIntensity:
        bucket === 'emissive'
          ? Math.max(0, userOverride?.emissiveIntensity ?? presetOverride?.emissiveIntensity ?? spec.defaults.emissiveIntensity)
          : 0,
    };
  }

  return {
    domain,
    preset: presetId,
    wear,
    zones,
  };
}

export interface PackedZoneLutBundle {
  baseColorTexture: DataTexture;
  metallicRoughnessTexture: DataTexture;
  opaqueMaterial: MeshStandardMaterial;
  emissiveMaterial: MeshStandardMaterial;
  textures: DataTexture[];
}

/**
 * Generates the `16×1` `NEAREST` `baseColorTexture` + `metallicRoughnessTexture` LUT pair
 * and consolidated `parabot_opaque` / `parabot_emissive` PBR materials for crowd-fast merged export.
 */
export function buildPackedZoneLutMaterials(palette: ResolvedMaterialPalette): PackedZoneLutBundle {
  const colorBytes = new Uint8Array(PACKED_ZONE_LUT_WIDTH * PACKED_ZONE_LUT_HEIGHT * 4);
  const mrBytes = new Uint8Array(PACKED_ZONE_LUT_WIDTH * PACKED_ZONE_LUT_HEIGHT * 4);

  // Fill neutral defaults across all 16 texels
  for (let i = 0; i < PACKED_ZONE_LUT_WIDTH; i++) {
    colorBytes[i * 4 + 0] = 180;
    colorBytes[i * 4 + 1] = 180;
    colorBytes[i * 4 + 2] = 180;
    colorBytes[i * 4 + 3] = 255;

    mrBytes[i * 4 + 0] = 255; // R (unused / occlusion)
    mrBytes[i * 4 + 1] = 128; // G = roughness (glTF 2.0 spec)
    mrBytes[i * 4 + 2] = 64;  // B = metalness (glTF 2.0 spec)
    mrBytes[i * 4 + 3] = 255;
  }

  const tmpColor = new Color();
  for (const resolved of Object.values(palette.zones)) {
    const idx = resolved.lutIndex;
    if (idx < 0 || idx >= PACKED_ZONE_LUT_WIDTH) continue;
    tmpColor.set(resolved.color);
    // Write sRGB bytes (Three.js Color stores linear internally; convert back to sRGB for SRGBColorSpace DataTexture)
    const srgb = tmpColor.clone().convertLinearToSRGB();
    colorBytes[idx * 4 + 0] = Math.round(Math.max(0, Math.min(1, srgb.r)) * 255);
    colorBytes[idx * 4 + 1] = Math.round(Math.max(0, Math.min(1, srgb.g)) * 255);
    colorBytes[idx * 4 + 2] = Math.round(Math.max(0, Math.min(1, srgb.b)) * 255);
    colorBytes[idx * 4 + 3] = 255;

    mrBytes[idx * 4 + 0] = 255;
    mrBytes[idx * 4 + 1] = Math.round(Math.max(0, Math.min(1, resolved.roughness)) * 255);
    mrBytes[idx * 4 + 2] = Math.round(Math.max(0, Math.min(1, resolved.metalness)) * 255);
    mrBytes[idx * 4 + 3] = 255;
  }

  const baseColorTexture = new DataTexture(
    colorBytes,
    PACKED_ZONE_LUT_WIDTH,
    PACKED_ZONE_LUT_HEIGHT,
    RGBAFormat,
    UnsignedByteType,
  );
  baseColorTexture.name = 'parabot_zone_base_color_lut';
  baseColorTexture.colorSpace = SRGBColorSpace;
  baseColorTexture.minFilter = NearestFilter;
  baseColorTexture.magFilter = NearestFilter;
  baseColorTexture.generateMipmaps = false;
  baseColorTexture.needsUpdate = true;

  const metallicRoughnessTexture = new DataTexture(
    mrBytes,
    PACKED_ZONE_LUT_WIDTH,
    PACKED_ZONE_LUT_HEIGHT,
    RGBAFormat,
    UnsignedByteType,
  );
  metallicRoughnessTexture.name = 'parabot_zone_mr_lut';
  metallicRoughnessTexture.colorSpace = LinearSRGBColorSpace;
  metallicRoughnessTexture.minFilter = NearestFilter;
  metallicRoughnessTexture.magFilter = NearestFilter;
  metallicRoughnessTexture.generateMipmaps = false;
  metallicRoughnessTexture.needsUpdate = true;

  const opaqueMaterial = new MeshStandardMaterial({
    name: 'parabot_opaque_lut',
    color: 0xffffff,
    map: baseColorTexture,
    roughness: 1.0,
    metalness: 1.0,
    roughnessMap: metallicRoughnessTexture,
    metalnessMap: metallicRoughnessTexture,
    emissive: 0x000000,
    emissiveIntensity: 0,
    vertexColors: true,
  });

  const primaryEmissiveZone: ParabotMaterialZoneId =
    palette.domain === 'bug' ? 'emissiveAccents' : 'emissiveOptics';
  const em = palette.zones[primaryEmissiveZone];
  const emissiveMaterial = new MeshStandardMaterial({
    name: 'parabot_emissive_mat',
    color: em.color,
    roughness: em.roughness,
    metalness: em.metalness,
    emissive: em.emissive,
    emissiveIntensity: em.emissiveIntensity,
    vertexColors: true,
  });

  return {
    baseColorTexture,
    metallicRoughnessTexture,
    opaqueMaterial,
    emissiveMaterial,
    textures: [baseColorTexture, metallicRoughnessTexture],
  };
}

/**
 * Resolves a source material name or `userData.materialZone` onto a canonical Parabot material zone.
 */
export function resolveZoneName(
  sourceMaterialName: string | undefined,
  userDataZone: unknown,
  zoneMap: Record<string, ParabotMaterialZoneId> | undefined,
  domain: ParabotDomain,
): ParabotMaterialZoneId {
  const validZones = new Set<string>(Object.keys(CANONICAL_ZONE_LUT_INDEX));

  if (typeof userDataZone === 'string' && validZones.has(userDataZone)) {
    return userDataZone as ParabotMaterialZoneId;
  }
  if (sourceMaterialName && zoneMap && zoneMap[sourceMaterialName]) {
    return zoneMap[sourceMaterialName];
  }
  if (sourceMaterialName?.startsWith('zone:')) {
    const stripped = sourceMaterialName.slice('zone:'.length);
    if (validZones.has(stripped)) {
      return stripped as ParabotMaterialZoneId;
    }
  }
  if (sourceMaterialName && validZones.has(sourceMaterialName)) {
    return sourceMaterialName as ParabotMaterialZoneId;
  }
  return domain === 'bug' ? 'dorsalChitin' : 'primaryArmor';
}
