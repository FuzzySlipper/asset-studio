import { BufferAttribute, Matrix4, MeshStandardMaterial, Mesh as Surface, Vector3, BufferGeometry } from 'three';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { figure } from '../gnm-anatomy/model';
import { joined, type Body } from './character';
import type { Mesh, Recipe } from './model';
import type { Maps } from './assets';
import type { Animator } from './motion';
import { clips } from './motion-export';
import type { Take } from './lip-sync';
import { prepareGame, type GameExport } from './game-export';
import { reduceGame } from './game-lod';

// Write the original atlas bytes through Three's binary writer. This works
// in both Node and the browser and avoids re-encoding normal channels via
// a colour-managed canvas. Preview kit and shading never enter the files.
type SkinMaps = Pick<Maps, 'colorBytes' | 'normalBytes' | 'dentalBytes'>;
function embed(
  exporter: GLTFExporter,
  skin: MeshStandardMaterial,
  mouth: MeshStandardMaterial,
  maps?: SkinMaps,
  garmentMaps?: GameExport['garmentMaps'],
) {
  exporter.register((writer) => ({
    async writeMaterialAsync(material, definition) {
      const garment = garmentMaps?.get(material);
      if (material !== skin && material !== mouth && !garment) return;
      // The image writer and document are available to exporter plugins
      // in the pinned Three version but absent from its type declarations.
      const api = writer as unknown as {
        json: { images?: object[]; textures?: object[] };
        processBufferViewImage: (b: Blob) => Promise<number>;
      };
      const images = (api.json.images ??= []),
        textures = (api.json.textures ??= []);
      async function add(bytes: Uint8Array, mimeType = 'image/jpeg') {
        const bufferView = await api.processBufferViewImage(new Blob([new Uint8Array(bytes)], { type: mimeType }));
        const source = images.push({ bufferView, mimeType }) - 1;
        return textures.push({ source }) - 1;
      }
      const pbr = definition.pbrMetallicRoughness as Record<string, unknown>;
      if (garment) {
        pbr.baseColorTexture = { index: await add(garment, 'image/png') };
        return;
      }
      if (!maps) return;
      pbr.baseColorTexture = { index: await add(material === skin ? maps.colorBytes : maps.dentalBytes) };
      if (material === skin) definition.normalTexture = { index: await add(maps.normalBytes), scale: 0.62 };
    },
  }));
}

// These parts inherit the head bone. The animation bake adds local eye
// transforms and deforms the connected teeth, gums and tongue in place.
function headPart(mesh: Mesh, p: Float32Array, world: Matrix4, eye: boolean) {
  const geo = new BufferGeometry();
  const pos = new Float32Array(mesh.map.length * 3),
    v = new Vector3();
  const center = new Vector3();
  for (let i = 0; i < mesh.count; i++) center.add(v.fromArray(p, 3 * (mesh.offset + i)));
  center.divideScalar(mesh.count);
  const colors = new Float32Array(pos.length);
  for (let i = 0; i < mesh.map.length; i++) {
    v.fromArray(p, 3 * (mesh.offset + mesh.map[i]));
    if (eye) {
      const r = Math.hypot(v.x - center.x, v.y - center.y);
      colors.set(r < 2.2 ? [0.008, 0.008, 0.008] : r < 6 ? [0.063, 0.099, 0.094] : [0.56, 0.52, 0.49], i * 3);
    }
    v.applyMatrix4(world).toArray(pos, i * 3);
  }
  if (eye) geo.setAttribute('color', new BufferAttribute(colors, 3));
  geo.setAttribute('position', new BufferAttribute(pos, 3));
  geo.setAttribute('uv', new BufferAttribute(mesh.uv, 2));
  geo.setIndex(new BufferAttribute(mesh.triangles, 1));
  geo.computeVertexNormals();
  const part = new Surface(
    geo,
    new MeshStandardMaterial({ color: eye ? 0xffffff : 0xb2a697, vertexColors: eye, roughness: eye ? 0.26 : 0.58 }),
  );
  part.name = mesh.name;
  return part;
}

export async function exportCharacter(
  meshes: Mesh[],
  points: Float32Array,
  name: string,
  recipe: Recipe,
  body: Body,
  maps?: SkinMaps,
  animate?: Animator,
  take?: Take,
  game?: GameExport,
) {
  const model = figure(body.frame, joined(body, meshes[0], points), false);
  const mesh = model.mesh;
  const skin = mesh.material as MeshStandardMaterial;
  const head = mesh.skeleton.bones.find((b) => b.name === 'head')!;
  const exporter = new GLTFExporter();
  mesh.name = 'Character';
  mesh.userData = {
    preset: name,
    face: recipe,
    body: body.build,
    source: 'MetaHuman LOD 0',
    muscles:
      'human-muscle-rig by Robin Neubauer, adapted from BodyParts3D © The Database Center for Life Science, CC BY 4.0. https://github.com/robin38n/human-muscle-rig',
  };
  const parts = meshes.slice(1).map((m, i) => headPart(m, points, body.world, i > 0));
  if (maps) {
    skin.color.set(0xffffff);
    skin.roughness = 0.63;
    parts[0].material.color.set(0xd8d8d8);
  }
  if (maps || game?.garmentMaps) embed(exporter, skin, parts[0].material, maps, game?.garmentMaps);
  mesh.geometry.setAttribute(
    'uv',
    new BufferAttribute(
      body.frame.pack.uv.map((v, i) => (i % 2 ? 1 - v : v)),
      2,
    ),
  );
  let disposeGame: (() => void) | undefined;
  try {
    mesh.updateMatrixWorld(true);
    if (game) {
      // Otherwise an export labelled for Motion Builder would carry the native rig.
      if (!animate) throw Error('Game export needs the facial rig to build the control shapes.');
      disposeGame = prepareGame(game, body, meshes, points, mesh, parts, animate);
      const animations = (await game.demo?.(mesh)) ?? [];
      const triangles = game.triangles
        ? await reduceGame(mesh, game.triangles, body.frame.pack, meshes[0], game.profile === 'mpfb-57-fps')
        : undefined;
      exporter.register((writer) => ({
        afterParse() {
          const { json } = writer as unknown as {
            json: { asset: { extras: object }; skins: object[]; nodes: { skin?: number }[] };
          };
          json.asset.extras = { rigProfile: game.profile, eyeMidpoint: mesh.userData.eyeAnchorRest, triangles };
          // All parts bind to this one skeleton in the same model space.
          // Three emits a separate skin for each identical binding.
          for (const node of json.nodes) if (node.skin !== undefined) node.skin = 0;
          json.skins.length = 1;
        },
      }));
      return (await exporter.parseAsync(mesh, { binary: true, trs: true, animations })) as ArrayBuffer;
    }
    for (const part of parts) head.attach(part);
    const animations = animate ? clips(model, body, meshes, parts, points, animate, take) : [];
    return (await exporter.parseAsync(mesh, { binary: true, trs: true, animations })) as ArrayBuffer;
  } finally {
    disposeGame?.();
    for (const part of parts) {
      part.geometry.dispose();
      part.material.dispose();
    }
    model.dispose();
  }
}
