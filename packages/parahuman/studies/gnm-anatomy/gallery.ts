import { bodyKey, describeFrame, examples } from './recipes';

// The gallery shows bakes at a common scale. Only opening an entry
// decompresses its authoring data.
export function gallery(ids: string[], open: (id: string, example: string) => void, card?: (key: string) => string) {
  const dialog = document.getElementById('library') as HTMLDialogElement;
  const by = document.getElementById('browse') as HTMLSelectElement;
  const selected = document.getElementById('filter') as HTMLSelectElement;
  const grid = document.getElementById('cards')!;
  const presets = Object.keys(examples);
  // Group short, medium and tall bodies in rows with like builds adjacent.
  const order = (id: string) => {
    const [sex, h, b] = id.split('_');
    return ['srt', 'med', 'tal'].indexOf(h) * 6 + (sex === 'f' ? 3 : 0) + ['unw', 'nrw', 'ovw'].indexOf(b);
  };
  const sorted = ids.slice().sort((a, b) => order(a) - order(b));
  function render() {
    const compareFrames = by.value === 'frames';
    grid.replaceChildren();
    for (const key of compareFrames ? sorted : presets) {
      const id = compareFrames ? key : selected.value;
      const example = compareFrames ? selected.value : key;
      const tile = document.createElement('button');
      const image = document.createElement('img');
      const asset = bodyKey(id, example);
      image.src = card
        ? card(asset)
        : 'data:image/png;base64,' + document.getElementById('card-' + asset)!.textContent;
      image.alt = '';
      image.width = 256;
      image.height = 384;
      const label = compareFrames ? describeFrame(key) : key;
      tile.append(image, label);
      tile.onclick = () => {
        dialog.close();
        open(id, example);
      };
      grid.append(tile);
    }
    grid.classList.toggle('series', !compareFrames);
  }
  let id = ids[0],
    example = presets[0];
  function choices() {
    const frames = by.value === 'frames';
    selected.replaceChildren();
    for (const k of frames ? presets : ids) selected.add(new Option(frames ? k : describeFrame(k), k));
    selected.value = frames ? example : id;
    render();
  }
  by.onchange = choices;
  selected.onchange = () => {
    if (by.value === 'frames') example = selected.value;
    else id = selected.value;
    render();
  };
  return (current: string, currentBuild: string) => {
    id = current;
    example = currentBuild || 'Original';
    choices();
    dialog.showModal();
  };
}
