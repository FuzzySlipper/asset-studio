import {
  Color,
  DataTexture,
  DoubleSide,
  LinearFilter,
  LinearMipmapLinearFilter,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  NoColorSpace,
  RepeatWrapping,
  RGBAFormat,
  SRGBColorSpace,
} from 'three';
import type { HumanParams } from './params';

export interface Palette {
  skin: Color;
  skinBase: Color;
  lips: Color;
  lipsDark: Color;
  skinShadow: Color;
  nails: Color;
  hair: Color;
  /** Hair painted with strokes. The strokes only darken, so this is lighter than the hair looks. */
  strands: Color;
  hairLight: Color;
  hairDark: Color;
  brows: Color;
  eye: Color;
  sclera: Color;
  eyeEmissive: number;
  ivory: Color;
  horn: Color;
  wing: Color;
  wingMembrane: Color;
  wingFeather: Color;
  tail: Color;
  lowerBody: Color;
  lowerBodyAccent: Color;
  pupil: Color;
  stubbleTint: Color;
  top: Color;
  cloak: Color;
  armor: Color;
  guard: Color;
  bottom: Color;
  shoe: Color;
  sole: Color;
  lace: Color;
  thread: Color;
  hat: Color;
  hatBand: Color;
  accent: Color;
  velvet: Color;
  button: Color;
  waistcoat: Color;
  waistcoatButton: Color;
  white: Color;
}

const WHITE = new Color('#ffffff');
const BLACK = new Color('#0a0a0a');

function mix(a: Color, b: Color, t: number): Color {
  return a.clone().lerp(b, t);
}

const buttonColor = (style: string | undefined, cloth: string): Color => new Color({ none: '#2f2118', horn: '#2f2118', brass: '#b48a3c', covered: cloth }[style ?? 'none']);

export function makePalette(params: HumanParams): Palette {
  const skin = new Color(params['style.skinTone']);
  const hair = new Color(params['style.hairColor']);
  const eye = new Color(params['style.eyeColor']);
  const lips = mix(skin, new Color('#8d4747'), 0.36);
  const lipsDark = mix(lips, new Color('#4d1c20'), 0.42);
  const stubble = mix(skin, hair, 0.55);
  const skinMatch = (params['fantasy.skinMatch'] ?? 'skin') === 'skin';
  const wingStyle = params['fantasy.wings'] ?? 'none';
  const customWing = new Color(params['fantasy.wingColor'] || '#5d332d');
  const wing =
    skinMatch && wingStyle === 'bat'
      ? mix(skin, new Color('#261714'), 0.14)
      : wingStyle === 'fairy' && skinMatch && (params['fantasy.wingColor'] || '#5d332d').toLowerCase() === '#5d332d'
        ? new Color('#8ad6d4')
        : customWing.clone();
  const wingMembrane =
    wingStyle === 'fairy'
      ? mix(wing, WHITE, 0.25)
      : mix(wing, new Color('#1e1210'), 0.18);
  const wingFeather =
    skinMatch && (params['fantasy.wingColor'] || '#5d332d').toLowerCase() === '#5d332d'
      ? new Color('#ece7dc')
      : customWing.clone();
  const tail = skinMatch ? skin.clone() : new Color(params['fantasy.tailColor'] || '#7d3932');
  const lowerCustom = new Color(params['fantasy.lowerBodyColor'] || '#3e5c45');
  const lowerAccentCustom = new Color(params['fantasy.lowerBodyAccent'] || '#a8ba96');
  const lowerStyle = params['fantasy.lowerBody'] ?? 'biped';
  const lowerBody =
    skinMatch && lowerStyle === 'serpent' && (params['fantasy.lowerBodyColor'] || '#3e5c45').toLowerCase() === '#3e5c45'
      ? mix(skin, new Color('#213626'), 0.42)
      : lowerCustom;
  const lowerBodyAccent =
    skinMatch && lowerStyle === 'serpent' && (params['fantasy.lowerBodyAccent'] || '#a8ba96').toLowerCase() === '#a8ba96'
      ? mix(skin, WHITE, 0.16)
      : lowerAccentCustom;
  return {
    skin,
    skinBase: skin.clone(),
    lips,
    lipsDark,
    skinShadow: mix(skin, new Color('#4a2c22'), 0.46),
    nails: mix(skin, WHITE, 0.28),
    hair,
    strands: new Color(...hair.clone().multiplyScalar(1.7).toArray().map((c) => Math.min(1, c)) as [number, number, number]),
    hairLight: mix(hair, WHITE, 0.24),
    hairDark: mix(hair, BLACK, 0.32),
    brows: mix(hair, BLACK, 0.18),
    eye,
    sclera: new Color(params['style.scleraColor'] || '#f0eae1'),
    eyeEmissive: Math.max(0, Math.min(1, Number(params['style.eyeEmissive'] ?? 0) || 0)),
    ivory: new Color('#ece3ca'),
    horn: new Color(params['fantasy.hornColor'] || '#3a312c'),
    wing,
    wingMembrane,
    wingFeather,
    tail,
    lowerBody,
    lowerBodyAccent,
    pupil: new Color('#12100e'),
    stubbleTint: stubble,
    top: new Color(params['outfit.topColor']),
    cloak: new Color(params['outfit.cloakColor']),
    armor: new Color(params['outfit.armorColor']),
    guard: new Color(params['outfit.guardColor']),
    bottom: new Color(params['outfit.bottomColor']),
    shoe: new Color(params['outfit.shoeColor']),
    sole: new Color(params['outfit.soleColor']),
    lace: new Color(params['outfit.laceColor']),
    // Waxed thread shows against the leather, light on dark.
    thread: mix(new Color(params['outfit.shoeColor']), new Color('#c9ab78'), 0.6),
    hat: new Color(params['outfit.hatColor']),
    hatBand: new Color(params['outfit.hatBandColor']),
    accent: new Color(params['outfit.accentColor']),
    velvet: mix(new Color(params['outfit.cloakColor']), BLACK, 0.62),
    button: buttonColor(params['outfit.buttons'], params['outfit.cloakColor']),
    waistcoat: new Color(params['outfit.waistcoatColor']),
    waistcoatButton: buttonColor(params['outfit.waistcoatButtons'], params['outfit.waistcoatColor']),
    white: WHITE.clone(),
  };
}

/** Convert a target albedo into a multiplicative vertex tint relative to a base. */
export function tintRatio(base: Color, target: Color): [number, number, number] {
  return [
    Math.min(1.6, target.r / Math.max(0.001, base.r)),
    Math.min(1.6, target.g / Math.max(0.001, base.g)),
    Math.min(1.6, target.b / Math.max(0.001, base.b)),
  ];
}

/** Deterministic grayscale noise tile, used as a subtle albedo map (never a normal map). */
export function makeNoiseTexture(
  seed: number,
  kind: 'skin' | 'cloth' | 'hair' | 'shoe',
  size = 64,
): DataTexture {
  const data = new Uint8Array(size * size * 4);
  let state = (seed * 2654435761) >>> 0;
  const rand = (): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const smooth = (x: number, y: number): number => {
    // Cheap value noise: four hashed corners with smoothstep interpolation.
    const xi = Math.floor(x);
    const yi = Math.floor(y);
    const xf = x - xi;
    const yf = y - yi;
    const hash = (a: number, b: number): number => {
      let h = Math.imul(a + seed * 31, 374761393) + Math.imul(b + seed * 17, 668265263);
      h = Math.imul(h ^ (h >>> 13), 1274126177);
      return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
    };
    const u = xf * xf * (3 - 2 * xf);
    const v = yf * yf * (3 - 2 * yf);
    const a = hash(xi, yi);
    const b = hash(xi + 1, yi);
    const c = hash(xi, yi + 1);
    const d = hash(xi + 1, yi + 1);
    return (a * (1 - u) + b * u) * (1 - v) + (c * (1 - u) + d * u) * v;
  };
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let value = 1;
      if (kind === 'skin') {
        value = 0.965 + smooth(x / 7, y / 7) * 0.035 + (rand() - 0.5) * 0.018;
      } else if (kind === 'cloth') {
        const weave = 0.965
          + 0.018 * Math.sin((x / size) * Math.PI * 56)
          + 0.012 * Math.sin((y / size) * Math.PI * 44);
        value = weave + (smooth(x / 5, y / 5) - 0.5) * 0.04 + (rand() - 0.5) * 0.012;
      } else if (kind === 'shoe') {
        const grain = (Math.sin((x / size) * Math.PI * 30) * 0.5 + 0.5) * 0.02;
        value = 0.95 + grain + (rand() - 0.5) * 0.03;
      } else {
        const flow = 0.9 + 0.08 * Math.sin((x / size) * Math.PI * 12 + smooth(x / 11, y / 3) * 5);
        value = flow + (rand() - 0.5) * 0.025;
      }
      const channel = Math.max(0, Math.min(255, Math.round(value * 255)));
      const offset = (y * size + x) * 4;
      data[offset] = channel;
      data[offset + 1] = channel;
      data[offset + 2] = channel;
      data[offset + 3] = 255;
    }
  }
  const texture = new DataTexture(data, size, size, RGBAFormat);
  texture.wrapS = RepeatWrapping;
  texture.wrapT = RepeatWrapping;
  texture.magFilter = LinearFilter;
  texture.minFilter = LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.colorSpace = SRGBColorSpace;
  texture.repeat.set(kind === 'cloth' ? 5 : kind === 'hair' ? 6 : 3, kind === 'cloth' ? 7 : 4);
  texture.needsUpdate = true;
  return texture;
}

/** Strokes that run along the hair, as a painter lays them. Mostly light and dark, with a little warmth in the lights. */
export function makeStrandTexture(seed: number, size = 256): DataTexture {
  const tone = new Float32Array(size * size).fill(0.62), warmth = new Float32Array(size * size), wrap = (v: number): number => ((v % size) + size) % size;
  let state = (seed * 48271) % 2147483647 || 1;
  const rand = (): number => (state = (state * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < 1100; i++) {
    const x = rand() * size, y = rand() * size, length = size * (0.12 + 0.36 * rand()), half = size * (0.0015 + 0.007 * rand() ** 2), bend = (rand() - 0.5) * size * 0.03, value = 0.34 + 0.66 * rand(), warm = rand() - 0.5, alpha = 0.3 + 0.45 * rand();
    for (let row = 0; row < length; row++) {
      const f = row / length, thin = half * Math.sqrt(Math.sin(Math.PI * Math.min(0.999, f + 0.04))), middle = x + bend * 4 * f * (1 - f);
      for (let c = Math.floor(middle - thin); c <= middle + thin + 1; c++) {
        const cover = alpha * Math.min(1, Math.max(0, thin + 0.5 - Math.abs(c - middle))), k = wrap(Math.floor(y) + row) * size + wrap(c);
        tone[k] += (value - tone[k]) * cover;
        warmth[k] += (warm - warmth[k]) * cover;
      }
    }
  }
  const data = new Uint8Array(size * size * 4);
  tone.forEach((t, k) => {
    for (const [c, tint] of [0.07, 0, -0.09].entries()) data[k * 4 + c] = Math.round(255 * Math.min(1, t * (1 + tint * warmth[k])));
    data[k * 4 + 3] = 255;
  });
  const texture = new DataTexture(data, size, size, RGBAFormat);
  texture.wrapS = texture.wrapT = RepeatWrapping;
  texture.magFilter = LinearFilter;
  texture.minFilter = LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.anisotropy = 4;
  texture.colorSpace = SRGBColorSpace;
  texture.needsUpdate = true;
  return texture;
}

/** Single hairs along v: their colour, with how far each reaches in the alpha, and the relief they give. */
function makeFineStrands(seed: number, size = 512): { map: DataTexture; normalMap: DataTexture } {
  const tone = new Float32Array(size * size).fill(0.4), warmth = new Float32Array(size * size), height = new Float32Array(size * size), reach = new Float32Array(size * size).fill(0.1), wrap = (v: number): number => ((v % size) + size) % size;
  let state = (seed * 48271) % 2147483647 || 1;
  const rand = (): number => (state = (state * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < 2600; i++) {
    const x = rand() * size, y = Math.floor(rand() * size), length = size * (0.35 + 0.6 * rand()), half = 0.7 + 1.5 * rand() ** 2, bend = (rand() - 0.5) * size * 0.035, value = 0.36 + 0.64 * rand() ** 0.8, warm = rand() - 0.5, far = rand();
    for (let row = 0; row < length; row++) {
      const f = row / length, thin = half * Math.min(1, 6 * Math.sin(Math.PI * Math.min(0.999, f + 0.01))), middle = x + bend * 4 * f * (1 - f);
      for (let c = Math.floor(middle - thin - 1); c <= middle + thin + 1; c++) {
        const off = (c - middle) / (thin + 0.5), cover = Math.max(0, 1 - off * off), k = wrap(y + row) * size + wrap(c);
        tone[k] += (value - tone[k]) * 0.8 * cover;
        warmth[k] += (warm - warmth[k]) * cover;
        height[k] = Math.max(0.55 * height[k], cover * (0.5 + 0.5 * value));
        reach[k] += (far - reach[k]) * Math.sqrt(cover);
      }
    }
  }
  const color = new Uint8Array(size * size * 4), relief = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const k = y * size + x, at = (dx: number, dy: number): number => height[wrap(y + dy) * size + wrap(x + dx)], n = [1.1 * (at(-1, 0) - at(1, 0)), 1.1 * (at(0, -1) - at(0, 1)), 1], l = Math.hypot(...n);
    for (const [c, tint] of [0.09, 0, -0.12].entries()) color[k * 4 + c] = Math.round(255 * Math.min(1, tone[k] * (1 + tint * warmth[k])));
    color[k * 4 + 3] = Math.round(255 * (0.5 + 0.5 * reach[k]));
    for (let c = 0; c < 3; c++) relief[k * 4 + c] = Math.round(127.5 + (127.5 * n[c]) / l);
    relief[k * 4 + 3] = 255;
  }
  const [map, normalMap] = [color, relief].map((data, i) => {
    const t = new DataTexture(data, size, size, RGBAFormat);
    t.wrapS = t.wrapT = RepeatWrapping;
    t.magFilter = LinearFilter;
    t.minFilter = LinearMipmapLinearFilter;
    t.generateMipmaps = true;
    t.anisotropy = 8;
    t.colorSpace = i ? NoColorSpace : SRGBColorSpace;
    t.needsUpdate = true;
    return t;
  });
  return { map, normalMap };
}

/** Gives grown hair single strands, frayed ends and a highlight that runs across it. The mesh carries how much of it is left in its colours. */
export function fineLocks(locks: MeshPhysicalMaterial, seed: number): void {
  Object.assign(locks, { ...makeFineStrands(seed), alphaTest: 0.5, roughness: 0.42, anisotropy: 0.7, specularIntensity: 0.75, envMapIntensity: 0.35 });
  locks.normalScale.set(0.35, 0.35);
  locks.needsUpdate = true;
}

export interface HumanMaterials {
  skin: MeshStandardMaterial;
  hair: MeshStandardMaterial;
  /** Hair grown from the scalp, and the thin layer under it that lets the skin show at the hairline. */
  locks: MeshPhysicalMaterial;
  scalp: MeshStandardMaterial;
  hat: MeshStandardMaterial;
  hatBand: MeshStandardMaterial;
  hatLining: MeshStandardMaterial;
  lips: MeshStandardMaterial;
  lipsDark: MeshStandardMaterial;
  skinShadow: MeshStandardMaterial;
  nails: MeshStandardMaterial;
  sclera: MeshStandardMaterial;
  iris: MeshStandardMaterial;
  pupil: MeshStandardMaterial;
  ivory: MeshStandardMaterial;
  horn: MeshStandardMaterial;
  wing: MeshStandardMaterial;
  wingMembrane: MeshStandardMaterial;
  wingFeather: MeshStandardMaterial;
  tail: MeshStandardMaterial;
  lowerBody: MeshStandardMaterial;
  lowerBodyAccent: MeshStandardMaterial;
  brow: MeshStandardMaterial;
  top: MeshStandardMaterial;
  cloak: MeshStandardMaterial;
  armor: MeshStandardMaterial;
  guard: MeshStandardMaterial;
  bottom: MeshStandardMaterial;
  shoe: MeshStandardMaterial;
  sole: MeshStandardMaterial;
  lace: MeshStandardMaterial;
  thread: MeshStandardMaterial;
  /** Eyelets and boot buttons. */
  fitting: MeshStandardMaterial;
  accent: MeshStandardMaterial;
  velvet: MeshStandardMaterial;
  button: MeshStandardMaterial;
  waistcoat: MeshStandardMaterial;
  waistcoatButton: MeshStandardMaterial;
  facialHair: MeshStandardMaterial;
  dispose: () => void;
}

export function makeMaterials(
  palette: Palette,
  seed: number,
  useTextures: boolean,
): HumanMaterials {
  const textures = useTextures
    ? {
        skin: makeNoiseTexture(seed + 1, 'skin'),
        cloth: makeNoiseTexture(seed + 2, 'cloth'),
        hair: makeNoiseTexture(seed + 3, 'hair'),
        shoe: makeNoiseTexture(seed + 4, 'shoe'),
        strands: makeStrandTexture(seed + 5),
      }
    : null;

  const standard = (color: Color, roughness: number, metalness = 0): MeshStandardMaterial =>
    new MeshStandardMaterial({ color, roughness, metalness, vertexColors: true });

  const skin = standard(palette.skin, 0.72);
  if (textures) skin.map = textures.skin;
  skin.envMapIntensity = 0.35;

  const hair = standard(palette.hair, 0.62);
  if (textures) hair.map = textures.hair;
  hair.envMapIntensity = 0.3;
  hair.side = DoubleSide;

  // Without the strokes the plain colour is the right one.
  const locks = new MeshPhysicalMaterial({ color: textures ? palette.strands : palette.hair, roughness: 0.52, metalness: 0, vertexColors: true }), scalp = standard(textures ? palette.strands : palette.hair, 0.8);
  if (textures) locks.map = scalp.map = textures.strands;
  locks.envMapIntensity = scalp.envMapIntensity = 0.3;
  Object.assign(scalp, { transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -1 });
  const hat = standard(palette.hat, 0.85), hatBand = standard(palette.hatBand, 0.5), hatLining = standard(mix(palette.hat, BLACK, 0.6), 0.95);

  const lips = standard(palette.lips, 0.5);
  lips.envMapIntensity = 0.25;

  const lipsDark = standard(palette.lipsDark, 0.55);
  const skinShadow = standard(palette.skinShadow, 0.76);

  const nails = standard(palette.nails, 0.42);
  nails.envMapIntensity = 0.3;

  const sclera = standard(palette.sclera, 0.24);
  sclera.vertexColors = false;
  if (palette.eyeEmissive > 1e-3) {
    sclera.emissive.copy(palette.sclera);
    sclera.emissiveIntensity = palette.eyeEmissive * 0.35;
  }
  const iris = standard(palette.eye, 0.2);
  iris.vertexColors = false;
  iris.envMapIntensity = 0.5;
  if (palette.eyeEmissive > 1e-3) {
    iris.emissive.copy(palette.eye);
    iris.emissiveIntensity = palette.eyeEmissive * 1.45;
  }
  const pupil = standard(palette.pupil, 0.18);
  pupil.vertexColors = false;
  const ivory = standard(palette.ivory, 0.34);
  ivory.vertexColors = false;
  ivory.envMapIntensity = 0.38;

  const horn = standard(palette.horn, 0.44);
  horn.vertexColors = false;
  horn.envMapIntensity = 0.35;

  const wing = standard(palette.wing, 0.66);
  wing.vertexColors = false;
  if (textures) wing.map = textures.skin;
  wing.envMapIntensity = 0.35;

  const wingMembrane = standard(palette.wingMembrane, 0.62);
  wingMembrane.vertexColors = false;
  wingMembrane.side = DoubleSide;
  if (textures) wingMembrane.map = textures.skin;
  wingMembrane.envMapIntensity = 0.35;

  const wingFeather = standard(palette.wingFeather, 0.78);
  wingFeather.vertexColors = false;
  wingFeather.side = DoubleSide;
  if (textures) wingFeather.map = textures.hair;
  wingFeather.envMapIntensity = 0.32;

  const tail = standard(palette.tail, 0.66);
  tail.vertexColors = false;
  if (textures) tail.map = textures.skin;
  tail.envMapIntensity = 0.35;

  const lowerBody = standard(palette.lowerBody, 0.44, 0.08);
  lowerBody.vertexColors = false;
  if (textures) lowerBody.map = textures.skin;
  lowerBody.envMapIntensity = 0.48;

  const lowerBodyAccent = standard(palette.lowerBodyAccent, 0.52, 0.06);
  lowerBodyAccent.vertexColors = false;
  if (textures) lowerBodyAccent.map = textures.skin;
  lowerBodyAccent.envMapIntensity = 0.42;

  const brow = standard(palette.brows, 0.6);
  const top = standard(palette.top, 0.88);
  if (textures) top.map = textures.cloth;
  top.side = DoubleSide;
  const cloak = standard(palette.cloak, 0.90);
  if (textures) cloak.map = textures.cloth;
  cloak.side = DoubleSide;
  const armor = standard(palette.armor, 0.34, 0.72);
  armor.vertexColors = false;
  armor.envMapIntensity = 0.9;
  const guard = standard(palette.guard, 0.6);
  guard.vertexColors = false;
  const bottom = standard(palette.bottom, 0.9);
  if (textures) bottom.map = textures.cloth;
  bottom.side = DoubleSide;
  const shoe = standard(palette.shoe, 0.78);
  if (textures) shoe.map = textures.shoe;
  const sole = standard(palette.sole, 0.74), lace = standard(palette.lace, 0.92), thread = standard(palette.thread, 0.85), fitting = standard(new Color('#8a7446'), 0.35, 0.7);
  for (const m of [sole, lace, thread, fitting]) m.vertexColors = false;
  const accent = standard(palette.accent, 0.82);
  const velvet = standard(palette.velvet, 0.98);
  velvet.side = DoubleSide;
  const button = standard(palette.button, 0.42);
  const waistcoat = standard(palette.waistcoat, 0.88);
  if (textures) waistcoat.map = textures.cloth;
  waistcoat.side = DoubleSide;
  const waistcoatButton = standard(palette.waistcoatButton, 0.42);
  const facialHair = standard(palette.brows, 0.62);
  if (textures) facialHair.map = textures.hair;

  const all = [skin, hair, locks, scalp, hat, hatBand, hatLining, lips, lipsDark, skinShadow, nails, sclera, iris, pupil, ivory, horn, wing, wingMembrane, wingFeather, tail, lowerBody, lowerBodyAccent, brow, top, cloak, armor, guard, bottom, shoe, sole, lace, thread, fitting, accent, velvet, button, waistcoat, waistcoatButton, facialHair];
  return {
    skin, hair, locks, scalp, hat, hatBand, hatLining, lips, lipsDark, skinShadow, nails, sclera, iris, pupil, ivory, horn, wing, wingMembrane, wingFeather, tail, lowerBody, lowerBodyAccent, brow, top, cloak, armor, guard, bottom, shoe, sole, lace, thread, fitting, accent, velvet, button, waistcoat, waistcoatButton, facialHair,
    dispose: () => {
      all.forEach((material) => material.dispose());
      textures?.skin.dispose();
      textures?.cloth.dispose();
      textures?.hair.dispose();
      textures?.shoe.dispose();
      textures?.strands.dispose();
      if (locks.normalMap) { locks.map?.dispose(); locks.normalMap.dispose(); }
    },
  };
}
