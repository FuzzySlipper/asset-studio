import {
  BufferAttribute,
  Color,
  DirectionalLight,
  HemisphereLight,
  OrthographicCamera,
  Scene,
  Vector3,
  WebGLRenderer,
} from 'three';
import { gunzipSync, strFromU8 } from 'fflate';
import { blank, bytes, channels, decode, evaluate, examples, exportSkin, figure, type Recipe } from './model';
import { joint, vector } from './geometry';
import type { Packet } from './bake';

const get = (id: string) => document.getElementById(id)!;
const region = (id: string) => get(id).querySelectorAll('button');
const canvas = document.querySelector('canvas')!;
const message = get('message');
const save = get('save') as HTMLButtonElement;

function start() {
  const baked = get('baked');
  const encoded = bytes(baked.textContent!);
  const packets: Record<string, Packet> = JSON.parse(strFromU8(gunzipSync(encoded)));
  baked.remove();
  const renderer = new WebGLRenderer({ canvas, antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(2, devicePixelRatio));
  renderer.setScissorTest(true);
  const camera = new OrthographicCamera(-1, 1, 1, -1, 0.01, 10);
  const scenes = [new Scene(), new Scene()];
  for (const scene of scenes) {
    scene.add(new HemisphereLight(0xfff8ec, 0xa7bdda, 0.81));
    const key = new DirectionalLight(0xfff2df, 2.9);
    key.position.set(-3, 5, 2);
    const rim = new DirectionalLight(0xd5e9ff, 2.6);
    rim.position.set(2, 1, -3);
    rim.name = 'rim';
    scene.add(key, rim);
  }
  const names = Object.keys(packets);
  for (const key of names) {
    const button = document.createElement('button');
    button.textContent = key;
    get('frame').append(button);
  }
  let name = names[0],
    focus = 'Torso',
    pose = 'Rest',
    example = 'Power',
    angle = '¾';
  let recipe = { ...examples.Power };
  let frame = decode(packets[name]);
  let pair = [figure(frame, frame.pack.basePositions), figure(frame, evaluate(frame, recipe))];
  const meta = frame.pack.id === 'metahuman';
  const label = meta ? 'MetaHuman' : 'GNM';
  get('basis').textContent = meta ? 'METAHUMAN LOD 0' : 'GNM BODY V4';
  get('base-name').textContent = label;
  get('source-name').textContent = meta ? 'Epic Games MetaHuman' : 'Google GNM';
  const correctives = get('correctives') as HTMLInputElement;
  get('dna-toggle').hidden = !meta;
  correctives.onchange = setPose;
  const azimuth: Record<string, number> = { Front: 0, '¾': -0.72, Side: -Math.PI / 2, Back: Math.PI };
  let yaw = azimuth[angle],
    pitch = 0.07,
    zoom = 1;
  function resetView() {
    yaw = azimuth[angle] ?? -0.72;
    pitch = 0.07;
    zoom = 1;
  }
  function render() {
    const w = canvas.clientWidth,
      h = canvas.clientHeight;
    if (!w || !h) return;
    renderer.setSize(w, h, false);
    const aspect = w / (2 * h);
    const { pack: b } = frame;
    const hip = joint(b, 'pelvis');
    const posed = (bone: string) => pair[0].mesh.getObjectByName(bone)!.getWorldPosition(new Vector3());
    const arm = posed('upperarm_r').lerp(posed('lowerarm_r'), 0.5);
    const center =
      focus === 'Arm'
        ? arm
        : focus === 'Belly'
          ? new Vector3(0, hip.y + 0.155, 0.06)
          : new Vector3(-0.04, hip.y + 0.264, 0.025);
    const [height, width] = focus === 'Arm' ? [0.46, 0.398] : focus === 'Belly' ? [0.53, 0.47] : [0.685, 0.653];
    const half = (Math.max(height, width / aspect) * 0.5) / zoom;
    camera.left = -half * aspect;
    camera.right = half * aspect;
    camera.top = half;
    camera.bottom = -half;
    camera.position
      .set(Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch))
      .multiplyScalar(3)
      .add(center);
    camera.lookAt(center);
    camera.updateProjectionMatrix();
    scenes.forEach((scene, k) => {
      for (const light of scene.children)
        if (light instanceof DirectionalLight) {
          light.position
            .set(...((light.name === 'rim' ? [2, 1, -3] : [-3, 4, 2]) as [number, number, number]))
            .applyQuaternion(camera.quaternion);
        }
      renderer.setScissor((k * w) / 2, 0, w / 2, h);
      renderer.setViewport((k * w) / 2, 0, w / 2, h);
      renderer.render(scene, camera);
    });
  }
  function install() {
    pair.forEach((f, k) => scenes[k].add(f.mesh));
    setPose();
  }
  function setPose() {
    correctives.disabled = pose === 'Rest';
    for (const f of pair) f.pose(pose, correctives.checked);
    render();
  }
  const sliders = new Map<keyof Recipe, HTMLInputElement>();
  function control(
    group: string,
    key: (typeof channels)[number] | 'litres' | 'support' | 'relief',
    label: string,
    min: number,
    max: number,
  ) {
    const row = document.createElement('label');
    row.className = 'control';
    row.textContent = label;
    const input = document.createElement('input');
    input.type = 'range';
    input.min = String(min);
    input.max = String(max);
    input.step = key === 'litres' ? '.1' : '.05';
    input.id = 'edit-' + key;
    input.oninput = () => {
      recipe[key] = input.valueAsNumber;
      example = '';
      update();
    };
    sliders.set(key, input);
    const out = document.createElement('output');
    out.htmlFor.add(input.id);
    row.append(input, out);
    get(group).append(row);
  }
  const labels = ['Deltoid', 'Biceps', 'Brachialis', 'Triceps', 'Forearm', 'Soft layer'];
  channels.forEach((key, i) =>
    control('arms', key, labels[i], key === 'cover' ? -0.2 : -0.35, key === 'cover' ? 1 : 1.35),
  );
  control('abdomen', 'litres', 'Volume', 0, 4);
  control('abdomen', 'support', 'Support', 0, 1);
  control('arms', 'relief', 'Definition', 0, 1);
  const gravity = get('gravity') as HTMLInputElement;
  gravity.onchange = () => {
    recipe.gravity = gravity.checked;
    example = '';
    update();
  };
  function select(id: string, name: string) {
    for (const el of region(id)) el.setAttribute('aria-pressed', String((el.value || el.textContent) === name));
  }

  let showChanges = false;
  const colors = ['#50617a', '#5ac7c0', '#ffe69a', '#fc743f'].map((hex) => new Color(hex));
  function shade(pos: Float32Array) {
    get('legend').hidden = !showChanges;
    get('shifts').setAttribute('aria-pressed', String(showChanges));
    const { geometry, material } = pair[1].mesh;
    if (material.vertexColors !== showChanges) {
      material.color.setHex(showChanges ? 0xffffff : 0xd9bb9e);
      material.vertexColors = showChanges;
      material.needsUpdate = true;
    }
    if (!showChanges) return;
    const { renderVerts, uvMap, basePositions } = frame.pack;
    const attr = geometry.getAttribute('color') || new BufferAttribute(new Float32Array(renderVerts * 3), 3);
    const tint = new Color();
    for (let i = 0; i < renderVerts; i++) {
      const v = uvMap[i];
      const scale = Math.min(3, 150 * vector(pos, v).distanceTo(vector(basePositions, v)));
      const k = Math.min(2, Math.floor(scale));
      tint.copy(colors[k]).lerp(colors[k + 1], scale - k);
      attr.setXYZ(i, tint.r, tint.g, tint.b);
    }
    attr.needsUpdate = true;
    geometry.setAttribute('color', attr);
  }
  function update() {
    for (const [key, input] of sliders) {
      const n = Number(recipe[key]);
      input.value = String(n);
      input.nextElementSibling!.textContent = key === 'litres' ? n.toFixed(1) + ' L' : Math.round(n * 100) + '%';
    }
    gravity.checked = recipe.gravity;
    sliders.get('support')!.disabled = !recipe.gravity;
    select('frame', name);
    select('examples', example);
    select('pattern', recipe.pattern);
    select('focus', focus);
    select('pose', pose);
    select('angle', angle);
    const pos = evaluate(frame, recipe),
      b = frame.pack;
    pair[1].update(pos);
    shade(pos);
    const shoulder = joint(b, 'upperarm_r'),
      elbow = joint(b, 'lowerarm_r');
    let skin = 0,
      belly = 0;
    const waistTop = joint(b, 'pelvis').y + 0.292;
    for (let i = 0; i < b.skinVerts; i++) {
      const off = vector(pos, i).sub(vector(b.basePositions, i));
      if (b.regions[i] === 4) skin = Math.max(skin, off.length());
      if (b.regions[i] === 0 && pos[i * 3 + 1] < waistTop) belly = Math.max(belly, off.z);
    }
    get('measure').replaceChildren();
    for (const [label, v] of [
      ['Upper arm length', shoulder.distanceTo(elbow)],
      ['Peak arm shift', skin],
      ['Belly shift', belly],
    ] as const) {
      const span = document.createElement('span'),
        strong = document.createElement('b');
      strong.textContent = (v * 1000).toFixed(1) + ' mm';
      span.append(label, strong);
      get('measure').append(span);
    }
    render();
  }
  function choices(id: string, set: (key: string) => void) {
    for (const btn of region(id))
      btn.onclick = () => {
        set(btn.value || btn.textContent!);
        update();
      };
  }
  for (const key of Object.keys(examples)) {
    const btn = document.createElement('button');
    btn.textContent = key;
    get('examples').append(btn);
  }
  choices('examples', (key) => {
    example = key;
    recipe = { ...examples[key] };
  });
  choices('frame', (key) => {
    if (key === name) return;
    name = key;
    pair.forEach((f) => {
      f.mesh.removeFromParent();
      f.dispose();
    });
    frame = decode(packets[key]);
    pair = [figure(frame, frame.pack.basePositions), figure(frame, evaluate(frame, recipe))];
    install();
  });
  choices('focus', (key) => {
    focus = key;
    zoom = 1;
    if (key === 'Belly') {
      angle = 'Side';
      pose = 'Raise';
      setPose();
      resetView();
    } else {
      angle = '¾';
      pose = 'Rest';
      setPose();
      resetView();
    }
  });
  choices('angle', (key) => {
    angle = key;
    resetView();
  });
  choices('pose', (key) => {
    pose = key;
    setPose();
  });
  choices('pattern', (key) => {
    example = '';
    recipe.pattern = key;
  });
  get('clear').onclick = () => {
    example = '';
    recipe = { ...blank };
    update();
  };
  get('shifts').onclick = () => {
    showChanges = !showChanges;
    update();
  };
  canvas.ondblclick = () => {
    angle = '¾';
    resetView();
    update();
  };
  let drag: { x: number; y: number } | null = null;
  canvas.onpointerdown = (e) => {
    canvas.setPointerCapture(e.pointerId);
    drag = { x: e.clientX, y: e.clientY };
  };
  canvas.onlostpointercapture = () => (drag = null);
  canvas.onpointermove = (e) => {
    if (!drag) return;
    yaw -= (e.clientX - drag.x) * 0.009;
    pitch = Math.max(-1, Math.min(1, pitch + (e.clientY - drag.y) * 0.008));
    drag = { x: e.clientX, y: e.clientY };
    angle = '';
    select('angle', angle);
    render();
  };
  canvas.onwheel = (e) => {
    e.preventDefault();
    zoom = Math.min(2.5, Math.max(0.65, zoom * Math.exp(-e.deltaY * 0.001)));
    render();
  };
  save.onclick = async () => {
    const filename = frame.pack.id + '-' + name.toLowerCase() + '-' + (example.toLowerCase() || 'custom') + '.glb';
    save.disabled = true;
    try {
      const glb = await exportSkin(frame, recipe);
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([glb], { type: 'model/gltf-binary' }));
      a.download = filename;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    } finally {
      save.disabled = false;
    }
  };
  install();
  update();
  save.disabled = false;
  message.hidden = true;
  new ResizeObserver(render).observe(canvas);
}
requestAnimationFrame(() => {
  try {
    start();
  } catch (error) {
    message.textContent = String(error);
    console.error(error);
  }
});
