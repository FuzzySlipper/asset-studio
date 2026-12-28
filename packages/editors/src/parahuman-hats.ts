import type { HumanParams } from '@asset-studio/parahuman';

/** The colour each hat starts in: black silk, then felts from brown to near black and weathered olive. */
export const HAT_COLORS: Partial<Record<HumanParams['outfit.hat'], string>> = { 'top-hat': '#241f22', 'wide-brim': '#6d5a45', bowler: '#33271f', slouch: '#665a41' };

/** The colour that goes with a change of hat, or null to keep the one there is because somebody chose it. */
export function hatColorFor(to: HumanParams['outfit.hat'], color: string): string | null {
  const own = HAT_COLORS[to], now = color.toLowerCase();
  return own && own !== now && Object.values(HAT_COLORS).includes(now) ? own : null;
}
