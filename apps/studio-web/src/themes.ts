export interface StudioThemePreset {
  id: string;
  label: string;
  description: string;
  scheme: 'dark' | 'light';
  vars: Record<string, string>;
}

export interface HubThemeDefaults {
  theme?: string;
  overrides?: Record<string, string>;
}

export interface ThemeSelection {
  themeId: string; // '' means follow Hub default
  accentOverride?: string; // optional #rrggbb override for --gold
}

const STORAGE_KEY = 'asset-studio.theme.v1';

export const STUDIO_THEMES: StudioThemePreset[] = [
  {
    id: 'obsidian-gold',
    label: 'Obsidian Gold',
    description: 'Default dark studio palette with warm gold & teal accents.',
    scheme: 'dark',
    vars: {
      '--bg': '#0f1217',
      '--surface': '#171b23',
      '--surface-2': '#1f2530',
      '--surface-3': '#283040',
      '--border': '#2c3444',
      '--border-hi': '#424f68',
      '--text': '#ece6d9',
      '--text-dim': '#9aa4b6',
      '--text-muted': '#6f7a8d',
      '--gold': '#e4a94c',
      '--gold-dim': 'rgba(228, 169, 76, 0.16)',
      '--teal': '#3dc4ab',
      '--teal-dim': 'rgba(61, 196, 171, 0.16)',
      '--blue': '#64a5f6',
      '--blue-dim': 'rgba(100, 165, 246, 0.16)',
      '--violet': '#b184f5',
      '--violet-dim': 'rgba(177, 132, 245, 0.18)',
      '--red': '#eb5d5d',
      '--red-dim': 'rgba(235, 93, 93, 0.18)',
      '--amber': '#f0a43b',
      '--amber-dim': 'rgba(240, 164, 59, 0.18)',
    },
  },
  {
    id: 'midnight-slate',
    label: 'Midnight Slate',
    description: 'Cool deep-blue slate with crisp cyan & sky accents.',
    scheme: 'dark',
    vars: {
      '--bg': '#0b101b',
      '--surface': '#121a2a',
      '--surface-2': '#192438',
      '--surface-3': '#22314b',
      '--border': '#263652',
      '--border-hi': '#3b537c',
      '--text': '#e6eefc',
      '--text-dim': '#95a8c6',
      '--text-muted': '#647999',
      '--gold': '#38bdf8',
      '--gold-dim': 'rgba(56, 189, 248, 0.16)',
      '--teal': '#34d399',
      '--teal-dim': 'rgba(52, 211, 153, 0.16)',
      '--blue': '#818cf8',
      '--blue-dim': 'rgba(129, 140, 248, 0.16)',
      '--violet': '#c084fc',
      '--violet-dim': 'rgba(192, 132, 252, 0.18)',
      '--red': '#f87171',
      '--red-dim': 'rgba(248, 113, 113, 0.18)',
      '--amber': '#fbbf24',
      '--amber-dim': 'rgba(251, 191, 36, 0.18)',
    },
  },
  {
    id: 'warm-parchment',
    label: 'Warm Parchment',
    description: 'Soft daylight paper theme with dark ink and antique brass.',
    scheme: 'light',
    vars: {
      '--bg': '#f4efe6',
      '--surface': '#fbf8f2',
      '--surface-2': '#efe8dc',
      '--surface-3': '#e4dac9',
      '--border': '#d8ccb8',
      '--border-hi': '#bca98d',
      '--text': '#241f18',
      '--text-dim': '#594e3f',
      '--text-muted': '#81735f',
      '--gold': '#a66314',
      '--gold-dim': 'rgba(166, 99, 20, 0.14)',
      '--teal': '#0f766e',
      '--teal-dim': 'rgba(15, 118, 110, 0.13)',
      '--blue': '#1d4ed8',
      '--blue-dim': 'rgba(29, 78, 216, 0.12)',
      '--violet': '#6d28d9',
      '--violet-dim': 'rgba(109, 40, 217, 0.13)',
      '--red': '#b91c1c',
      '--red-dim': 'rgba(185, 28, 28, 0.13)',
      '--amber': '#b45309',
      '--amber-dim': 'rgba(180, 83, 9, 0.14)',
    },
  },
  {
    id: 'forest-moss',
    label: 'Forest Moss',
    description: 'Deep woodland pine dark theme with sage & amber highlights.',
    scheme: 'dark',
    vars: {
      '--bg': '#0d1411',
      '--surface': '#141e19',
      '--surface-2': '#1c2a23',
      '--surface-3': '#24362d',
      '--border': '#293e33',
      '--border-hi': '#3f5f4e',
      '--text': '#e6efe9',
      '--text-dim': '#9ab2a4',
      '--text-muted': '#6b8576',
      '--gold': '#7dd87d',
      '--gold-dim': 'rgba(125, 216, 125, 0.16)',
      '--teal': '#4fd1c5',
      '--teal-dim': 'rgba(79, 209, 197, 0.16)',
      '--blue': '#63b3ed',
      '--blue-dim': 'rgba(99, 179, 237, 0.16)',
      '--violet': '#b794f4',
      '--violet-dim': 'rgba(183, 148, 244, 0.18)',
      '--red': '#f56565',
      '--red-dim': 'rgba(245, 101, 101, 0.18)',
      '--amber': '#ecc94b',
      '--amber-dim': 'rgba(236, 201, 75, 0.18)',
    },
  },
  {
    id: 'lavender-purple',
    label: 'Lavender Purple',
    description: 'Deep amethyst dark theme with soft lavender & lilac accents.',
    scheme: 'dark',
    vars: {
      '--bg': '#120f1c',
      '--surface': '#1a1529',
      '--surface-2': '#231d36',
      '--surface-3': '#2e2647',
      '--border': '#392f59',
      '--border-hi': '#564785',
      '--text': '#f1ecfa',
      '--text-dim': '#b5a8d4',
      '--text-muted': '#8476a8',
      '--gold': '#b892ff',
      '--gold-dim': 'rgba(184, 146, 255, 0.18)',
      '--teal': '#5eead4',
      '--teal-dim': 'rgba(94, 234, 212, 0.16)',
      '--blue': '#93b4ff',
      '--blue-dim': 'rgba(147, 180, 255, 0.16)',
      '--violet': '#d8b4fe',
      '--violet-dim': 'rgba(216, 180, 254, 0.2)',
      '--red': '#f87171',
      '--red-dim': 'rgba(248, 113, 113, 0.18)',
      '--amber': '#f6c177',
      '--amber-dim': 'rgba(246, 193, 119, 0.18)',
    },
  },
  {
    id: 'rose-velvet',
    label: 'Rose Velvet',
    description: 'Rich plum-charcoal dark theme with rose-gold & lavender.',
    scheme: 'dark',
    vars: {
      '--bg': '#150f16',
      '--surface': '#1e1620',
      '--surface-2': '#281e2b',
      '--surface-3': '#352739',
      '--border': '#3e2d43',
      '--border-hi': '#5c4463',
      '--text': '#f4e9f2',
      '--text-dim': '#b89fb5',
      '--text-muted': '#8a7087',
      '--gold': '#f08ca8',
      '--gold-dim': 'rgba(240, 140, 168, 0.18)',
      '--teal': '#5eead4',
      '--teal-dim': 'rgba(94, 234, 212, 0.15)',
      '--blue': '#93c5fd',
      '--blue-dim': 'rgba(147, 197, 253, 0.16)',
      '--violet': '#d8b4fe',
      '--violet-dim': 'rgba(216, 180, 254, 0.18)',
      '--red': '#fb7185',
      '--red-dim': 'rgba(251, 113, 133, 0.18)',
      '--amber': '#f6ad55',
      '--amber-dim': 'rgba(246, 173, 85, 0.18)',
    },
  },
  {
    id: 'amiga-workbench',
    label: 'Amiga Workbench',
    description: 'Retro cobalt-blue workbench with classic tangerine & cream.',
    scheme: 'dark',
    vars: {
      '--bg': '#0c1d3d',
      '--surface': '#122750',
      '--surface-2': '#183366',
      '--surface-3': '#204280',
      '--border': '#295096',
      '--border-hi': '#4273c4',
      '--text': '#f5f2e6',
      '--text-dim': '#b0c4e8',
      '--text-muted': '#7a96c7',
      '--gold': '#ff8c2b',
      '--gold-dim': 'rgba(255, 140, 43, 0.22)',
      '--teal': '#4ee3c1',
      '--teal-dim': 'rgba(78, 227, 193, 0.18)',
      '--blue': '#7cc4ff',
      '--blue-dim': 'rgba(124, 196, 255, 0.18)',
      '--violet': '#c8a2ff',
      '--violet-dim': 'rgba(200, 162, 255, 0.18)',
      '--red': '#ff6b6b',
      '--red-dim': 'rgba(255, 107, 107, 0.2)',
      '--amber': '#ffd166',
      '--amber-dim': 'rgba(255, 209, 102, 0.2)',
    },
  },
  {
    id: 'high-contrast',
    label: 'High Contrast',
    description: 'Pitch-black OLED background with maximum legibility.',
    scheme: 'dark',
    vars: {
      '--bg': '#000000',
      '--surface': '#0b0d10',
      '--surface-2': '#141820',
      '--surface-3': '#1e2430',
      '--border': '#384152',
      '--border-hi': '#6b7a94',
      '--text': '#ffffff',
      '--text-dim': '#d1d8e6',
      '--text-muted': '#9ca6ba',
      '--gold': '#ffd447',
      '--gold-dim': 'rgba(255, 212, 71, 0.22)',
      '--teal': '#38f2cc',
      '--teal-dim': 'rgba(56, 242, 204, 0.2)',
      '--blue': '#6bb8ff',
      '--blue-dim': 'rgba(107, 184, 255, 0.2)',
      '--violet': '#cf9eff',
      '--violet-dim': 'rgba(207, 158, 255, 0.22)',
      '--red': '#ff6464',
      '--red-dim': 'rgba(255, 100, 100, 0.22)',
      '--amber': '#ffb340',
      '--amber-dim': 'rgba(255, 179, 64, 0.22)',
    },
  },
];

const THEME_BY_ID = new Map(STUDIO_THEMES.map((t) => [t.id, t]));

export function getThemePreset(id: string | undefined): StudioThemePreset {
  if (id && THEME_BY_ID.has(id)) return THEME_BY_ID.get(id)!;
  return STUDIO_THEMES[0];
}

export function loadThemeSelection(): ThemeSelection {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { themeId: '' };
    const parsed = JSON.parse(raw) as Partial<ThemeSelection>;
    return {
      themeId: typeof parsed.themeId === 'string' ? parsed.themeId : '',
      accentOverride: typeof parsed.accentOverride === 'string' ? parsed.accentOverride : undefined,
    };
  } catch {
    return { themeId: '' };
  }
}

export function saveThemeSelection(sel: ThemeSelection): void {
  try {
    if (!sel.themeId && !sel.accentOverride) {
      window.localStorage.removeItem(STORAGE_KEY);
    } else {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(sel));
    }
  } catch {
    // Ignore storage restrictions.
  }
}

function hexToRgba(hex: string, alpha: number): string | null {
  const m = hex.trim().match(/^#([0-9a-f]{6})$/i);
  if (!m) return null;
  const n = parseInt(m[1], 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export function applyStudioTheme(hubDefault?: HubThemeDefaults | null, selection?: ThemeSelection): StudioThemePreset {
  const sel = selection ?? loadThemeSelection();
  const effectiveId = sel.themeId || hubDefault?.theme || 'obsidian-gold';
  const preset = getThemePreset(effectiveId);
  const root = document.documentElement;

  for (const [k, v] of Object.entries(preset.vars)) {
    root.style.setProperty(k, v);
  }
  // Apply Hub-level CSS variable overrides when following the Hub default theme.
  if (!sel.themeId && hubDefault?.overrides) {
    for (const [k, v] of Object.entries(hubDefault.overrides)) {
      if (k.startsWith('--') && typeof v === 'string' && v.trim()) {
        root.style.setProperty(k, v.trim());
      }
    }
  }
  // Apply per-browser accent override if chosen.
  if (sel.accentOverride) {
    root.style.setProperty('--gold', sel.accentOverride);
    const dim = hexToRgba(sel.accentOverride, preset.scheme === 'light' ? 0.14 : 0.18);
    if (dim) root.style.setProperty('--gold-dim', dim);
  }

  root.dataset.theme = preset.id;
  root.dataset.themeScheme = preset.scheme;
  root.style.colorScheme = preset.scheme;
  return preset;
}
