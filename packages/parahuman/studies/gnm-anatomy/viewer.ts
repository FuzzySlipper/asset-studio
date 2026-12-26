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
import {
  blank,
  embeddedSource,
  decode,
  evaluate,
  examples,
  exportSkin,
  figure,
  original,
  type Surface,
  type Recipe,
} from './model';
import {
  arms,
  trunk,
  legs,
  fat,
  keys,
  dimensions,
  bodyKey,
  describeFrame,
  limits,
  proportions,
  bustControls,
  templates,
} from './recipes';
import { projectLibrary, type ConfiguredBody } from './project';
import { gallery } from './gallery';
import { joint, vector } from './geometry';
import { dimensionsOf } from './proportions';

const get = (id: string) => document.getElementById(id)!;
const region = (id: string) => get(id).querySelectorAll('button');
const canvas = document.querySelector('canvas')!;
const message = get('message');
const save = get('save') as HTMLButtonElement;

async function start() {
  const embedded: string[] = JSON.parse(get('baked').textContent!);
  const project = embedded.length ? undefined : await projectLibrary();
  if (!embedded.length && !project) return;
  const names = project?.frames ?? embedded;
  const load = async (id: string) =>
    decode(project ? await project.source(id) : embeddedSource(id, (key) => get(key).textContent!), id);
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
  const meta = names[0].startsWith('m_');
  function choice(group: string, value: string, label: string) {
    const btn = document.createElement('button');
    btn.value = value;
    btn.textContent = label;
    get(group).append(btn);
  }
  get('frame').hidden = meta;
  get('meta-frame').hidden = !meta;
  if (meta)
    for (const [id, values] of Object.entries(dimensions)) {
      for (const [value, label] of Object.entries(values)) choice(id, value, label);
    }
  else for (const id of names) choice('frame', id, id);
  let name = project?.current?.frame ?? names[0],
    focus = 'Full',
    pose = 'Rest',
    example = project ? (project.current?.name ?? 'Original') : 'Power',
    angle = '¾';
  let recipe = { ...(project?.current?.recipe ?? examples[example]) };
  let frame = await load(name);
  const pair = [figure(frame, original(frame)), figure(frame, evaluate(frame, recipe))];

  const label = meta ? 'MetaHuman' : 'GNM';
  if (!project) {
    get('basis').textContent = meta ? 'METAHUMAN LOD 0' : 'GNM BODY V4';
    get('open').textContent = 'Library · ' + names.length * Object.keys(examples).length;
  }
  let pinned = false;
  let reference: { frame: string; recipe: Recipe; label: string } | undefined;
  const pin = get('pin') as HTMLButtonElement;
  get('base-name').textContent = label + ' base';
  pin.onclick = () => {
    pinned = !pinned;
    pin.textContent = pinned ? 'Unpin' : 'Pin left';
    pin.setAttribute('aria-pressed', String(pinned));
    reference = pinned
      ? { frame: name, recipe: { ...recipe }, label: describeFrame(name) + ' · ' + (example || 'Custom') }
      : undefined;
    get('base-name').textContent = reference?.label ?? label + ' base';
    get('build-name').textContent = example || 'Custom';
    replaceFigure(0, pinned ? evaluate(frame, recipe) : original(frame));
    setPose();
  };
  function replaceFigure(index: number, points: Surface) {
    pair[index].mesh.removeFromParent();
    pair[index].dispose();
    pair[index] = figure(frame, points);
    scenes[index].add(pair[index].mesh);
  }
  get('source-name').textContent = meta ? 'Epic Games MetaHuman' : 'Google GNM';
  const correctives = get('correctives') as HTMLInputElement;
  const bands = get('bands') as HTMLInputElement;
  bands.onchange = render;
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
    // Keep both panes at the same scale. For detail, center each camera
    // on its own skeleton so a short arm stays in view beside a tall one.
    const k = Math.max(pair[0].scale, pair[1].scale);
    const [height, width] =
      focus === 'Full'
        ? [2.05, pose === 'Raise' ? 1.96 : 1.36]
        : focus === 'Legs'
          ? [1.18 * k, 0.75 * k]
          : focus === 'Arm'
            ? [0.46 * k, 0.398 * k]
            : focus === 'Belly'
              ? [0.53 * k, 0.47 * k]
              : [0.76 * k, 0.88 * k];
    const half = (Math.max(height, width / aspect) * 0.5) / zoom;
    camera.left = -half * aspect;
    camera.right = half * aspect;
    camera.top = half;
    camera.bottom = -half;
    const offset = new Vector3(
      Math.sin(yaw) * Math.cos(pitch),
      Math.sin(pitch),
      Math.cos(yaw) * Math.cos(pitch),
    ).multiplyScalar(3);
    camera.updateProjectionMatrix();
    scenes.forEach((scene, k) => {
      const { mesh, scale } = pair[k];
      pair[k].bands.value = bands.checked;
      const posed = (bone: string) => mesh.getObjectByName(bone)!.getWorldPosition(new Vector3());
      const hip = posed('pelvis');
      const center =
        focus === 'Full'
          ? new Vector3(0, 0.916, 0.02)
          : focus === 'Legs'
            ? new Vector3(0, hip.y * 0.56, 0.03)
            : focus === 'Arm'
              ? posed('upperarm_r').lerp(posed('lowerarm_r'), 0.5)
              : focus === 'Belly'
                ? new Vector3(0, hip.y + 0.155 * scale, 0.06 * scale)
                : new Vector3(0, hip.y + 0.245 * scale, 0.025 * scale);
      camera.position.copy(offset).add(center);
      camera.lookAt(center);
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
  function control(group: string, key: keyof typeof limits, label: string, min: number, max: number) {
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
  for (const [group, list] of Object.entries({ arms, legs, trunk, fat, proportions, bustControls })) {
    for (const [key, label] of Object.entries(list)) {
      const channel = key as keyof typeof limits;
      const [min, max] = limits[channel];
      control(group, channel, label, min, max);
    }
  }
  control('abdomen', 'litres', 'Volume', 0, 4);
  control('abdomen', 'support', 'Support', 0, 1);
  control('arms', 'relief', 'Definition', 0, 1);
  const gravity = get('gravity') as HTMLInputElement;
  const bustGravity = get('bust-gravity') as HTMLInputElement;
  bustGravity.onchange = () => {
    recipe.bustGravity = bustGravity.checked;
    example = '';
    update();
  };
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
      input.nextElementSibling!.textContent =
        key === 'litres' || key === 'bust'
          ? (n * (key === 'bust' ? 2 : 1) * frame.scale ** 3).toFixed(key === 'bust' ? 2 : 1) + ' L'
          : Math.round(n * 100) + '%';
    }
    gravity.checked = recipe.gravity;
    sliders.get('support')!.disabled = !recipe.gravity;
    bustGravity.checked = recipe.bustGravity;
    sliders.get('bustSupport')!.disabled = !recipe.bustGravity;
    sliders.get('bustDrape')!.disabled = !recipe.bustGravity;
    select('bust-pattern', recipe.bustPattern);
    if (meta) keys(dimensions).forEach((key, i) => select(key, name.split('_')[i]));
    else select('frame', name);
    const approved = project?.status(name, recipe);
    get('build-name').textContent = approved?.name || example || 'Custom';
    if (reference) {
      get('base-name').textContent = reference.label;
      const left = reference.recipe;
      const changed = keys(recipe).filter((key) => recipe[key] !== left[key]);
      if (reference.frame === name && !get('bust').hidden && changed.length === 1 && changed[0] in bustControls) {
        const key = changed[0] as keyof typeof bustControls;
        const setting = (r: Recipe) =>
          bustControls[key] +
          ' ' +
          (key === 'bust' ? (2 * r.bust * frame.scale ** 3).toFixed(2) + ' L' : Math.round(100 * r[key]) + '%');
        get('base-name').textContent = setting(left);
        get('build-name').textContent = setting(recipe);
      }
    }
    select('examples', approved?.custom ? '' : example);
    select('shape-examples', approved?.custom ? '' : example);
    select('pattern', recipe.pattern);
    select('focus', focus);
    select('pose', pose);
    select('angle', angle);
    const surface = evaluate(frame, recipe),
      pos = surface.points,
      b = frame.pack;
    if (pair[1].update(surface)) pair[1].pose(pose, correctives.checked);
    shade(pos);

    const shapeView = !get('shape').hidden || !get('bust').hidden;
    const measures: [string, number][] = [['Height', frame.height]];
    if (!get('bust').hidden) {
      measures.push(
        ['Chest depth', dimensionsOf(frame.anchors, pos).chest],
        ['Added reach', surface.forward],
        ['Drop', surface.drop],
      );
    } else if (shapeView) {
      const d = dimensionsOf(frame.anchors, pos);
      measures.push(
        ['Shoulder width', d.shoulders],
        ['Chest depth', d.chest],
        ['Waist width', d.waist],
        ['Hip width', d.hips],
      );
    } else {
      let leg = 0,
        skin = 0,
        torso = 0,
        belly = 0;
      const waistTop = joint(b, 'pelvis').y + 0.292 * frame.scale;
      for (let i = 0; i < b.skinVerts; i++) {
        const off = vector(pos, i).sub(vector(b.basePositions, i));
        if (b.regions[i] === 0 && pos[3 * i + 1] >= waistTop) torso = Math.max(torso, off.length());
        if (b.regions[i] === 8) leg = Math.max(leg, off.length());
        if (b.regions[i] === 4) skin = Math.max(skin, off.length());
        if (b.regions[i] === 0 && pos[i * 3 + 1] < waistTop) belly = Math.max(belly, off.z);
      }
      measures.push(['Arm shift', skin], ['Chest / back', torso], ['Belly shift', belly], ['Leg shift', leg]);
    }
    get('measure').replaceChildren();
    for (const [label, v] of measures) {
      const span = document.createElement('span'),
        strong = document.createElement('b');
      strong.textContent =
        shapeView || label === 'Height' ? (v * 100).toFixed(1) + ' cm' : (v * 1000).toFixed(1) + ' mm';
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
  for (const key of keys(templates)) choice('shape-examples', key, key);
  choices('shape-examples', (key) => {
    example = key;
    recipe = { ...templates[key] };
  });
  get('clear-shape').onclick = () => {
    for (const key of keys(proportions)) recipe[key] = 0;
    example = '';
    update();
  };
  get('clear-bust').onclick = () => {
    for (const key of keys(bustControls)) recipe[key] = blank[key];
    recipe.bustGravity = true;
    recipe.bustPattern = 'natural';
    example = '';
    update();
  };
  let loading = false;
  async function switchFrame(key: string, build?: string, body?: ConfiguredBody) {
    if (loading) return;
    loading = true;
    pin.disabled = true;
    save.disabled = true;
    project?.busy(true);
    get('open').toggleAttribute('disabled', true);
    get('meta-frame').inert = true;
    try {
      if (key !== name) {
        message.hidden = false;
        message.textContent = 'Loading ' + describeFrame(key) + '…';
        // Let the loading label paint before decoding the selected body.
        await new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
        const next = await load(key);
        name = key;
        frame = next;
        if (!pinned) replaceFigure(0, original(frame));
        replaceFigure(1, evaluate(frame, recipe));
        setPose();
      }
      if (build) {
        example = build;
        recipe = { ...(body?.recipe ?? examples[example]) };
        focus = 'Full';
        angle = '¾';
        pose = 'Rest';
        showChanges = false;
        resetView();
        setPose();
      }
      update();
      message.hidden = true;
    } catch (err) {
      message.hidden = false;
      message.textContent = String(err);
    } finally {
      loading = false;
      pin.disabled = false;
      if (project) {
        project.busy(false);
        project.status(name, recipe);
      } else save.disabled = false;
      get('open').removeAttribute('disabled');
      get('meta-frame').inert = false;
    }
  }
  choices('frame', (key) => void switchFrame(key));
  keys(dimensions).forEach((id, i) =>
    choices(id, (value) => {
      const parts = name.split('_');
      parts[i] = value;
      void switchFrame(parts.join('_'));
    }),
  );
  const showLibrary = gallery(names, switchFrame, project?.card);
  get(project ? 'compare' : 'open').onclick = () => showLibrary(name, examples[example] ? example : 'Original');
  // A previous pinned comparison may have just been removed from the game.
  project?.connect(
    (body) => void switchFrame(body.frame, body.name, body),
    () => ({ frame: name, recipe }),
    () => {
      if (pinned) pin.click();
    },
  );
  function tab(id: string) {
    select('group', id);
    document.querySelectorAll<HTMLElement>('.panel').forEach((p) => (p.hidden = p.id !== id));
  }
  choices('group', tab);
  tab('shape');
  choices('focus', (key) => {
    focus = key;
    if (key !== 'Full' && get('shape').hidden && get('bust').hidden)
      tab(key === 'Arm' ? 'arms' : key === 'Belly' ? 'belly' : key === 'Legs' ? 'legs' : 'trunk');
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
    recipe.pattern = key as Recipe['pattern'];
  });
  choices('bust-pattern', (key) => {
    example = '';
    recipe.bustPattern = key as Recipe['bustPattern'];
  });
  get('clear').onclick = () => {
    example = 'Original';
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
    const filename = (project?.current?.key ?? bodyKey(name, example || 'custom')) + '.glb';
    save.disabled = true;
    try {
      const glb = await exportSkin(frame, recipe);
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([glb], { type: 'model/gltf-binary' }));
      a.download = filename;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    } finally {
      if (project) project.status(name, recipe);
      else save.disabled = false;
    }
  };
  install();
  update();
  if (!project) save.disabled = false;
  message.hidden = true;
  new ResizeObserver(render).observe(canvas);
}
requestAnimationFrame(async () => {
  try {
    await start();
  } catch (error) {
    message.textContent = String(error);
    console.error(error);
  }
});
