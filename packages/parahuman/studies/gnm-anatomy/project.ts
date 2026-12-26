import { describeFrame, type Recipe } from './recipes';
import { unpackSource } from './source';

export interface ConfiguredBody {
  key: string;
  name: string;
  frame: string;
  recipe: Recipe;
  custom?: boolean;
}
interface Catalog {
  inherited: boolean;
  approved: string[];
  ready: boolean;
  bodies: ConfiguredBody[];
}

const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const button = (id: string) => get<HTMLButtonElement>(id);
const input = (id: string) => get<HTMLInputElement>(id);
const select = (id: string) => get<HTMLSelectElement>(id);
const describe = (b: ConfiguredBody) => b.name + ' · ' + describeFrame(b.frame);
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

// Only the Studio page opts into project storage. The portable viewer has
// its own inert data blocks and never needs this API.
export async function projectLibrary() {
  const project = new URLSearchParams(location.search).get('project');
  const url = '/api/v1/' + (project ? 'p/' + encodeURIComponent(project) + '/' : '') + 'parahuman-bodies';
  async function request(path: string, init?: RequestInit) {
    const res = await fetch(url + path, init);
    const data = await res.json();
    if (!res.ok) throw Error(data.error || res.statusText);
    return data;
  }
  let catalog: Catalog = await request('/catalog');
  const frames = [...new Set(catalog.bodies.map((b) => b.frame))];
  const find = (key: string) => catalog.bodies.find((b) => b.key === key)!;
  const card = (key: string) => url + '/cards/' + key;
  async function source(frame: string) {
    const part = async (kind: string) => {
      const res = await fetch(url + '/frames/' + frame + '/' + kind);
      if (!res.ok) throw Error('Missing ' + frame + ' data. Run studio parahuman bodies prepare on the Studio host.');
      return new Uint8Array(await res.arrayBuffer());
    };
    const [primary, physique] = await Promise.all([part('primary'), part('physique')]);
    return unpackSource(primary, physique);
  }

  const manager = get<HTMLDialogElement>('collection'),
    naming = get<HTMLDialogElement>('naming');
  const picker = select('picker');
  const grid = get('project-cards'),
    search = input('search');
  const byFrame = select('filter-frame'),
    byBuild = select('filter-build');
  const apply = button('commit-selection'),
    save = button('commit-save');
  const key = input('body-key'),
    name = input('body-name');
  const choices = () => catalog.approved.map(find);
  let selected = new Set(catalog.approved);
  let managing = false;
  let current = choices().find((b) => b.key === 'm_med_nrw-power') ?? choices()[0];
  let cards: Record<string, string> = {};
  let visible: ConfiguredBody[] = [];
  let onPick: (b: ConfiguredBody) => void;
  let onSelection: () => void;
  let getEdit: () => { frame: string; recipe: Recipe };

  const issue = (dialog: HTMLDialogElement, text: string) => {
    dialog.querySelector('.issue')!.textContent = text;
  };
  function counts() {
    get('open').textContent = 'Approved · ' + catalog.approved.length;
    apply.textContent = 'Apply · ' + selected.size;
    get('selection-info').textContent = managing
      ? 'Select bodies to include in this game. ' +
        visible.length +
        ' shown · ' +
        selected.size +
        ' selected in total.'
      : (catalog.inherited ? 'Using shared defaults' : 'Project selection') +
        ' · ' +
        visible.length +
        ' of ' +
        catalog.approved.length +
        ' approved';
  }
  function refresh() {
    get('open').hidden = !catalog.approved.length;
    picker.replaceChildren(new Option('Unsaved body', ''), ...choices().map((b) => new Option(describe(b), b.key)));
    picker.options[0].disabled = true;
    picker.value = current?.key ?? '';
    counts();
  }

  // Filters only change which cards are on screen. Editing a filtered page
  // cannot discard selections in another frame or physique.
  function render() {
    const query = search.value.trim().toLowerCase();
    visible = (managing ? catalog.bodies : choices()).filter(
      (b) =>
        (!byFrame.value || b.frame === byFrame.value) &&
        (!byBuild.value || (b.custom ? 'project' : b.name) === byBuild.value) &&
        (b.key + ' ' + describe(b)).toLowerCase().includes(query),
    );
    counts();
    grid.replaceChildren();
    for (const b of visible) {
      const tile = document.createElement('button');
      tile.dataset.key = b.key;
      tile.title = b.key;
      tile.setAttribute('aria-label', describe(b));
      const image = document.createElement('img');
      image.alt = '';
      image.loading = 'lazy';
      if (!b.custom) image.src = card(b.key);
      else if (cards[b.key]) image.src = 'data:image/png;base64,' + cards[b.key];
      const title = document.createElement('strong');
      title.textContent = b.name;
      const label = document.createElement('span');
      label.textContent = describeFrame(b.frame);
      const code = document.createElement('code');
      code.textContent = b.key;
      tile.append(image, title, label, code);
      if (managing) tile.setAttribute('aria-pressed', String(selected.has(b.key)));
      tile.onclick = () => {
        if (!managing) {
          manager.close();
          pick(b);
          return;
        }
        if (selected.has(b.key)) selected.delete(b.key);
        else selected.add(b.key);
        tile.setAttribute('aria-pressed', String(selected.has(b.key)));
        counts();
      };
      grid.append(tile);
    }
    if (!visible.length) grid.textContent = 'No bodies match these filters.';
  }
  function show(edit: boolean) {
    managing = edit;
    selected = new Set(catalog.approved);
    issue(manager, '');
    get('collection-title').textContent = edit ? 'Manage approvals' : 'Approved bodies';
    get('cancel-selection').textContent = edit ? 'Cancel' : 'Close';
    for (const element of [apply, get('add-shown'), get('clear-shown')]) element.hidden = !edit;
    const list = edit ? catalog.bodies : choices();
    byFrame.replaceChildren(
      new Option('All frames', ''),
      ...[...new Set(list.map((b) => b.frame))].map((id) => new Option(describeFrame(id), id)),
    );
    byBuild.replaceChildren(
      new Option('All physiques', ''),
      ...[...new Set(list.map((b) => (b.custom ? 'project' : b.name)))].map(
        (n) => new Option(n === 'project' ? 'Custom bodies' : n, n),
      ),
    );
    search.value = '';
    render();
    manager.showModal();
    if (list.some((b) => b.custom && !cards[b.key])) {
      void request('/custom-cards')
        .then((result) => {
          cards = result;
          for (const img of grid.querySelectorAll('img')) {
            const png = cards[img.parentElement!.dataset.key!];
            if (png) img.src = 'data:image/png;base64,' + png;
          }
        })
        .catch((e) => issue(manager, 'Custom previews unavailable. ' + errorText(e)));
    }
  }
  search.oninput = byBuild.onchange = byFrame.onchange = render;
  get('cancel-selection').onclick = () => manager.close();
  get('add-shown').onclick = () => {
    for (const b of visible) selected.add(b.key);
    render();
  };
  get('clear-shown').onclick = () => {
    for (const b of visible) selected.delete(b.key);
    render();
  };
  async function commit(path: string, payload: object) {
    catalog = await request(path, {
      method: path === '/approved' ? 'PUT' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    selected = new Set(catalog.approved);
    refresh();
  }
  apply.onclick = async () => {
    apply.disabled = true;
    try {
      await commit('/approved', { keys: [...selected] });
      manager.close();
      if (!catalog.approved.length || !current) {
        location.reload();
        return;
      }
      onSelection?.();
      if (!selected.has(current.key)) pick(choices()[0]);
    } catch (e) {
      issue(manager, errorText(e));
    } finally {
      apply.disabled = false;
    }
  };

  function pick(b: ConfiguredBody) {
    current = b;
    picker.value = b.key;
    onPick(b);
  }
  picker.onchange = () => pick(find(picker.value));
  function hint() {
    const replace = Boolean(current?.custom && key.value === current.key);
    save.textContent = replace ? 'Update and approve' : 'Save and approve';
    get('save-hint').textContent = replace
      ? 'This updates the saved configuration. Change the key to save a copy.'
      : 'Saves the frame and all controls in parahuman-bodies.json and adds this key to the approved set.';
  }
  get('configure').onclick = () => {
    get('save-frame').textContent = describeFrame(getEdit().frame);
    name.value = current?.custom ? current.name : '';
    key.value = current?.custom ? current.key : '';
    let auto = !key.value;
    key.oninput = () => {
      auto = !key.value;
      hint();
    };
    name.oninput = () => {
      if (auto)
        key.value = name.value
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-|-$/g, '');
      hint();
    };
    hint();
    issue(naming, '');
    naming.showModal();
    name.focus();
    name.select();
  };
  get('cancel-save').onclick = () => naming.close();
  get('save-form').onsubmit = async (event) => {
    event.preventDefault();
    save.disabled = true;
    const id = key.value;
    try {
      await commit('/save', {
        key: id,
        name: name.value.trim(),
        ...getEdit(),
        replace: Boolean(current?.custom && current.key === id),
      });
      delete cards[id];
      naming.close();
      pick(find(id));
    } catch (e) {
      issue(naming, errorText(e));
    } finally {
      save.disabled = false;
    }
  };

  document.title = 'Body Library';
  get('title').textContent = 'Body Library';
  // The face study is a separate optional pack. Open in its own tab so
  // comparison never resets an unsaved body or changes project approvals.
  const study = get<HTMLAnchorElement>('face-study');
  const studyUrl = '/face-study.html' + (project ? '?project=' + encodeURIComponent(project) : '');
  study.href = studyUrl;
  void fetch('/face-study.html', { method: 'HEAD' })
    .then((res) => {
      study.hidden = !res.ok;
    })
    .catch(() => {
      study.hidden = true;
    });
  get('basis').parentElement!.textContent = project || 'Current game';
  get('save').classList.remove('save');
  get('manage').hidden = false;
  get('choose').onclick = get('manage').onclick = () => show(true);
  get('open').onclick = () => show(false);
  const main = document.querySelector('main')!;
  const empty = get('empty');
  if (!catalog.ready) {
    main.hidden = true;
    empty.hidden = false;
    empty.textContent =
      'Install the MetaHuman authoring pack on the Studio host with studio parahuman bodies prepare, then reload this page.';
    for (const id of ['open', 'manage', 'save']) get(id).hidden = true;
    return;
  }
  if (!current) {
    main.hidden = true;
    empty.hidden = false;
    get('open').hidden = get('save').hidden = true;
    await new Promise<void>((resolve) => {
      get('design').onclick = () => resolve();
    });
    empty.hidden = true;
    main.hidden = false;
    get('save').hidden = false;
  }
  refresh();
  get('current').hidden = false;
  get('compare').hidden = false;
  const expand = (expanded: boolean) => {
    get('author').hidden = !expanded;
    get('templates').textContent = expanded ? 'Hide preset controls' : 'Explore all presets';
    get('templates').setAttribute('aria-expanded', String(expanded));
  };
  get('templates').onclick = () => expand(get('author').hidden);
  expand(!current);
  return {
    frames,
    source,
    card,
    get current() {
      return current;
    },
    connect(open: typeof onPick, edit: typeof getEdit, selectionChanged: () => void) {
      onPick = open;
      getEdit = edit;
      onSelection = selectionChanged;
      get('configure').hidden = false;
    },
    busy(value: boolean) {
      for (const id of ['manage', 'configure', 'picker']) get(id).inert = value;
    },
    status(frame: string, recipe: Recipe) {
      // The fragment carries the current edit, including unsaved values,
      // without changing the approved catalogue or persisting a draft.
      const saved =
        current &&
        current.frame === frame &&
        Object.entries(current.recipe).every(([k, v]) => recipe[k as keyof Recipe] === v);
      picker.value = saved ? current.key : '';
      study.href =
        studyUrl +
        '#' +
        encodeURIComponent(
          JSON.stringify({
            frame,
            recipe,
            key: saved ? current.key : 'draft',
            name: saved ? current.name : 'Current edit',
          }),
        );
      get('identity').textContent = saved ? current.key + ' · Approved' : 'Unsaved edits · ' + describeFrame(frame);
      button('save').disabled = !saved;
      button('save').title = saved
        ? 'Download the approved rest skin'
        : 'Save and approve this body before exporting it';
      return saved ? current : undefined;
    },
  };
}
