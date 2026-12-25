import { describe, expect, it } from 'vitest';
import {
  assignRelief,
  freeName,
  isId,
  putLegend,
  putPieceRows,
  putRelief,
  readKitDocument,
  removeLegend,
  removeRelief,
  renameRelief,
  type KitFile,
} from '../src/index.js';

/** Laid out by hand as the games' own files are, with fields the lab does not know. */
const HAND = `[
  {
    "type": "voxel_kit", "id": "kit", "surfaces": "set",
    "pieces": {
      "kerb": {
        "rows": ["#", "=", "="],
        "legend": {"#": [{"from": 0, "to": 1, "surface": "trim"}], "=": [{"from": 0, "to": 2, "surface": "trim"}]}
      },
      "niche": {
        "rows": [
          "####",
          "#..#",
          "####"
        ],
        "legend": {
          "#": [{"from": 0, "to": 1, "surface": "main"}],
          ".": [{"from": -3, "to": 0}]
        },
        "note": "kept"
      }
    },
    "styles": {}
  },
  {
    "type": "surface_set",
    "id": "set",
    "surfaces": {
      "stone": {
        "texture": "t",
        "size": [8.0, 8.0],
        "density": 2300,
        "worn": "stone_worn"
      },
      "stone_worn": {"texture": "t", "size": [8.0, 8.0]},
      "trim": {"color": "#123456"}
    }
  }
]
`;

function open(files: KitFile[] = [{ path: 'kit.json', text: HAND }]) {
  const document = readKitDocument(files);
  return { document, kit: document.kits[0], set: document.sets[0], text: files[0].text };
}

/** The lines of `after` that `before` has not, and the other way about. */
function changes(before: string, after: string): { gone: string[]; come: string[] } {
  const [old, now] = [before.split('\n'), after.split('\n')];
  const rest = now.slice();
  const gone = old.filter((line) => {
    const at = rest.indexOf(line);
    if (at < 0) return true;
    rest.splice(at, 1);
    return false;
  });
  return { gone, come: rest };
}

const PLATE = { picture: ['####', '#..#', '####'], border: 1, wear: 0.25 };

describe('edits to a hand-laid file', () => {
  it('adds the first relief before the surfaces and touches nothing else', () => {
    const { document, set, text } = open();
    const after = putRelief(document, set, 'plate', PLATE)[0].text;
    expect(changes(text, after)).toEqual({
      gone: [],
      come: [
        '    "reliefs": {',
        '      "plate": {',
        '        "picture": [',
        '          "####",',
        '          "#..#",',
        '          "####"',
        '        ],',
        '        "border": 1,',
        '        "wear": 0.25',
        '      }',
        '    },',
      ],
    });
    expect(open([{ path: 'kit.json', text: after }]).set.spec.reliefs).toEqual({ plate: PLATE });
  });

  it('changes one line for one half cube, and none for no change', () => {
    const first = open(putRelief(open().document, open().set, 'plate', PLATE));
    expect(putRelief(first.document, first.set, 'plate', PLATE)[0]).toBe(first.document.files[0]);
    const after = putRelief(first.document, first.set, 'plate', { ...PLATE, picture: ['####', '#.##', '####'] })[0].text;
    expect(changes(first.text, after)).toEqual({ gone: ['          "#..#",'], come: ['          "#.##",'] });
  });

  it('gives a surface and what it wears to a relief, and gives the file back as it was when all is taken away', () => {
    const one = open(putRelief(open().document, open().set, 'plate', PLATE));
    const two = open(assignRelief(one.document, one.set, 'stone', 'plate'));
    expect(changes(one.text, two.text)).toEqual({
      gone: ['        "worn": "stone_worn"', '      "stone_worn": {"texture": "t", "size": [8.0, 8.0]},'],
      come: [
        '        "worn": "stone_worn",',
        '        "relief": "plate"',
        '      "stone_worn": {"texture": "t", "size": [8.0, 8.0], "relief": "plate"},',
      ],
    });
    const renamed = open(renameRelief(two.document, two.set, 'plate', 'bolted'));
    expect(renamed.set.spec.surfaces.stone_worn.relief).toBe('bolted');
    expect(Object.keys(renamed.set.spec.reliefs!)).toEqual(['bolted']);
    expect(removeRelief(renamed.document, renamed.set, 'bolted')[0].text).toBe(HAND);
  });

  it('refuses a name that is taken, and finds a free one', () => {
    const one = open(putRelief(open().document, open().set, 'plate', PLATE));
    const two = open(putRelief(one.document, one.set, 'plate_2', PLATE));
    expect(() => renameRelief(two.document, two.set, 'plate', 'plate_2')).toThrow('already');
    expect(freeName('plate', two.set.spec.reliefs)).toBe('plate_3');
    expect(freeName('seams', two.set.spec.reliefs)).toBe('seams');
    expect(['plate_2', 'Plate', '2nd', 'a b', ''].map(isId)).toEqual([true, false, false, false, false]);
  });

  it('edits the rows and the legend of a piece where they stand', () => {
    const { document, kit, text } = open();
    expect(changes(text, putPieceRows(document, kit, 'niche', ['####', '#.##', '####'])[0].text)).toEqual({
      gone: ['          "#..#",'],
      come: ['          "#.##",'],
    });
    expect(changes(text, putPieceRows(document, kit, 'kerb', ['#', '#', '='])[0].text)).toEqual({
      gone: ['        "rows": ["#", "=", "="],'],
      come: ['        "rows": ["#", "#", "="],'],
    });
    const deeper = putLegend(document, kit, 'niche', '.', [{ from: -5, to: 0 }])[0].text;
    expect(changes(text, deeper)).toEqual({
      gone: ['          ".": [{"from": -3, "to": 0}]'],
      come: ['          ".": [{"from": -5, "to": 0}]'],
    });
    const more = open(putLegend(document, kit, 'niche', '+', [{ from: 0, to: 2, surface: 'trim' }]));
    expect(changes(text, more.text).come).toContain('          "+": [{"from": 0, "to": 2, "surface": "trim"}]');
    expect(removeLegend(more.document, more.kit, 'niche', '+')[0].text).toBe(HAND);
  });

  it('keeps CRLF, tabs and a byte order mark', () => {
    const windows = `\uFEFF${HAND.replace(/\n/g, '\r\n').replace(/ {2}/g, '\t')}`;
    const { document, set } = open([{ path: 'kit.json', text: windows }]);
    const after = putRelief(document, set, 'plate', PLATE)[0].text;
    expect(after.startsWith('\uFEFF[')).toBe(true);
    expect(after.replace(/\r\n/g, '')).not.toContain('\n');
    expect(after).toContain('\r\n\t\t\t"plate": {\r\n\t\t\t\t"picture": [\r\n\t\t\t\t\t"####",');
    const again = open([{ path: 'kit.json', text: after }]);
    expect(removeRelief(again.document, again.set, 'plate')[0].text).toBe(windows);
  });
});
