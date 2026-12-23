import { hasBodyKernel, registerExternalBodyPack } from '@asset-studio/parahuman';

/** Studio transports the fitted basis alongside its recipe. Standalone hosts
 * can use the same value without an HTTP server or local filesystem paths. */
export interface GnmFit {
  id: string;
  heightM: number;
  headFit: boolean;
  silhouetteIoU: number;
  pack: string;
  diagnostic?: string;
}

export type GnmFitRunner = (request: FormData) => Promise<GnmFit>;

export function registerGnmFit(fit: GnmFit): void {
  if (hasBodyKernel(fit.id)) return;
  const binary = atob(fit.pack);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
  // An unmatched id would get dropped by recipe sanitation and silently
  // replace the fitted body with the preset.
  const kernel = registerExternalBodyPack(bytes);
  if (kernel.id !== fit.id) throw new Error(`Loaded ${kernel.id} in place of fitted body ${fit.id}`);
}
