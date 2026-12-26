import { DEFAULT_PARAMS, isLasted, type HumanParams } from '@asset-studio/parahuman';

/** The older footwear starts in this pale colour, which suits sneakers. */
const PALE = DEFAULT_PARAMS['outfit.shoeColor'];
export const SHOE_LEATHER = '#5a3a24';

/**
 * The colour that goes with a change of footwear, or null to keep the one there is. Shoes made on a last start in
 * brown leather when nobody has chosen a colour. `started` says that the brown came from here, so that going back
 * to the older footwear brings its own colour back.
 */
export function shoeColorFor(from: string, to: HumanParams['outfit.shoes'], color: string, started: boolean): string | null {
  if (isLasted(from) === isLasted(to)) return null;
  if (isLasted(to)) return color.toLowerCase() === PALE ? SHOE_LEATHER : null;
  return started && color === SHOE_LEATHER ? PALE : null;
}
