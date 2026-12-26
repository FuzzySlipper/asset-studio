import { Texture, SRGBColorSpace } from 'three';
import { decode as bodyFrame } from '../gnm-anatomy/model';
import { unpackSource } from '../gnm-anatomy/source';
import { bodyFor, library, type Registration, type Build } from './character';

export type Maps = {
  color: Texture;
  normal: Texture;
  dental: Texture;
  colorBytes: Uint8Array;
  normalBytes: Uint8Array;
  dentalBytes: Uint8Array;
};
export function unpack(raw: string) {
  const str = atob(raw);
  const bytes = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) bytes[i] = str.charCodeAt(i);
  return bytes;
}
export async function asset(name: string) {
  const inline = document.getElementById('asset-' + name);
  if (inline) return unpack(inline.textContent!);
  const res = await fetch('/face-study-data/' + encodeURIComponent(name));
  if (!res.ok) throw Error('Missing ' + name + '. Install the character study assets on the Studio host.');
  return new Uint8Array(await res.arrayBuffer());
}

async function map(name: string, color: boolean) {
  const bytes = await asset(name);
  const img = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
  const texture = new Texture(img);
  texture.flipY = false;
  if (color) texture.colorSpace = SRGBColorSpace;
  texture.needsUpdate = true;
  return { texture, bytes };
}

let dental: ReturnType<typeof map> | undefined;
export async function fetchMaps(name: string): Promise<Maps> {
  const [c, n, d] = await Promise.all([
    map(name + '.color.jpg', true),
    map(name + '.normal.jpg', false),
    (dental ??= map('dental.jpg', true)),
  ]);
  return {
    color: c.texture,
    normal: n.texture,
    dental: d.texture,
    colorBytes: c.bytes,
    normalBytes: n.bytes,
    dentalBytes: d.bytes,
  };
}

export function loadBodies(registration: Registration) {
  // Keep only the active frame pair. A frame includes all body muscle
  // fields and NeDO results and can serve many different physiques.
  const cache = new Map<string, Promise<ReturnType<typeof bodyFrame>>>();
  return async (build: Build) => {
    const id = build.frame;
    let frame = cache.get(id);
    if (!frame) {
      frame = Promise.all([asset(id + '.primary.gz'), asset(id + '.physique.gz')]).then(([a, b]) =>
        bodyFrame(unpackSource(a, b), id),
      );
      if (cache.size >= 2) cache.delete(cache.keys().next().value!);
      cache.set(id, frame);
      frame.catch(() => cache.delete(id));
    }
    return bodyFor(await frame, build, registration);
  };
}

export async function choices(registration: Registration) {
  const frames = Object.keys(registration.transforms);
  const project = new URLSearchParams(location.search).get('project');
  if (!project) return { builds: library(frames), initial: undefined };
  const response = await fetch('/api/v1/p/' + encodeURIComponent(project) + '/parahuman-bodies');
  if (!response.ok) throw Error('Cannot load approved bodies for ' + project);
  const data = await response.json();
  const builds: Build[] = data.bodies.filter((b: Build) => data.approved.includes(b.key));
  const initial: Build | undefined = location.hash
    ? JSON.parse(decodeURIComponent(location.hash.slice(1)))
    : undefined;
  if (initial && frames.includes(initial.frame) && !builds.some((b) => b.key === initial.key))
    builds.unshift(initial);
  return { builds, initial };
}
