#!/usr/bin/env python3
"""Perceptual visual critic for the splat benchmark using gemini-4-hydrogen (medium thinking).

Complements hard pixel/geometry metrics with Patch's stated visual priorities:
  - Face & identity fidelity (35%): small limb distortions are forgivable when face readability holds.
  - Sealed coherence (30%): a solid, watertight, unified character beats noisy/fragmented detail chasing.
  - Art style & shading integrity (15%): preserves painterly style without muddy crush or harsh baked light.
  - Multi-view & close-up consistency (10%): side/3Q/back/close-up agree with front without seams or streaks.
  - Hands, silhouette & props (10%): readable hands/weapons/hems without hazy halo floaters.

Usage:
  python3 visual_critic.py score SHEET.png --character 454 --ref front.png [--out critic.json]
  python3 visual_critic.py compare SHEET_A.png SHEET_B.png --label-a 3dgs --label-b 2dgs --character 454 --ref front.png
"""
import argparse
import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path

from PIL import Image, ImageDraw

DEFAULT_MODEL = 'gemini-4-hydrogen'
DEFAULT_THINKING = 'medium'

CRITIC_WEIGHTS = {
    'face_identity_score': 0.35,
    'coherence_sealed_score': 0.30,
    'art_style_shading_score': 0.15,
    'multiview_consistency_score': 0.10,
    'hands_silhouette_score': 0.10,
}

SCORE_SCHEMA = {
    'type': 'object',
    'properties': {
        'face_identity_score': {'type': 'number', 'minimum': 1, 'maximum': 10},
        'coherence_sealed_score': {'type': 'number', 'minimum': 1, 'maximum': 10},
        'art_style_shading_score': {'type': 'number', 'minimum': 1, 'maximum': 10},
        'multiview_consistency_score': {'type': 'number', 'minimum': 1, 'maximum': 10},
        'hands_silhouette_score': {'type': 'number', 'minimum': 1, 'maximum': 10},
        'overall_game_ready_score': {'type': 'number', 'minimum': 1, 'maximum': 10},
        'fatal_flaws': {'type': 'array', 'items': {'type': 'string'}},
        'top_3_defects': {'type': 'array', 'items': {'type': 'string'}},
        'strengths': {'type': 'array', 'items': {'type': 'string'}},
        'verdict_summary': {'type': 'string'},
    },
    'required': [
        'face_identity_score', 'coherence_sealed_score', 'art_style_shading_score',
        'multiview_consistency_score', 'hands_silhouette_score', 'overall_game_ready_score',
        'fatal_flaws', 'top_3_defects', 'strengths', 'verdict_summary',
    ],
}

COMPARE_SCHEMA = {
    'type': 'object',
    'properties': {
        'winner_overall': {'type': 'string', 'enum': ['LEFT', 'RIGHT', 'TIE']},
        'winner_face_identity': {'type': 'string', 'enum': ['LEFT', 'RIGHT', 'TIE']},
        'winner_sealed_coherence': {'type': 'string', 'enum': ['LEFT', 'RIGHT', 'TIE']},
        'winner_art_style': {'type': 'string', 'enum': ['LEFT', 'RIGHT', 'TIE']},
        'winner_multiview': {'type': 'string', 'enum': ['LEFT', 'RIGHT', 'TIE']},
        'margin': {'type': 'string', 'enum': ['decisive', 'clear', 'slight', 'tie']},
        'left_score_10': {'type': 'number', 'minimum': 1, 'maximum': 10},
        'right_score_10': {'type': 'number', 'minimum': 1, 'maximum': 10},
        'reasoning': {'type': 'string'},
        'left_weaknesses': {'type': 'array', 'items': {'type': 'string'}},
        'right_weaknesses': {'type': 'array', 'items': {'type': 'string'}},
    },
    'required': [
        'winner_overall', 'winner_face_identity', 'winner_sealed_coherence',
        'winner_art_style', 'winner_multiview', 'margin',
        'left_score_10', 'right_score_10', 'reasoning', 'left_weaknesses', 'right_weaknesses',
    ],
}

SYSTEM_INSTRUCTION = (
    'You are an adversarial, sharp-eyed 3D character art director evaluating Gaussian splat / billboard-splat '
    'character bakes for a stylized painted first-person RPG. Be brutally honest — do not grade generously. '
    'CRITICAL EVALUATION PRIORITIES: '
    '1) Not all errors are equal: FACE & IDENTITY FIDELITY matters most (eyes, brows, nose, mouth, expression, likeness). '
    'Small proportions or limb inaccuracies are forgivable if the face is crisp and recognizable, whereas a melted, blurry, '
    'crosseyed, or ghosted face is a severe penalty. '
    '2) SEALED COHERENCE beats chasing fine detail at all costs: a solid, watertight, visually unified character scores much '
    'higher than one with wispy floaters, see-through holes, double silhouettes, or shredded splat fuzz even if the latter has '
    'occasional sharper flecks. '
    '3) Judge art-style preservation (painted brushwork, clear tonal separation, no muddy grey crush or harsh conflicting baked '
    'lighting), 360-degree consistency (side/back/oblique views), and readable hands/weapons/hems. '
    'Anchor scores realistically: 9-10 = release hero quality with near-zero flaws; 7-8 = clean playable asset with minor '
    'softness; 5-6 = noticeable face blur, seams, or halo artifacts; 3-4 = obvious holes, melted face, or heavy floaters; '
    '1-2 = broken geometry/unrecognizable.'
)


def weighted_composite(scores):
    """Compute weighted 0-100 perceptual score from the five 1-10 rubric axes."""
    total = sum(float(scores[k]) * w for k, w in CRITIC_WEIGHTS.items())
    return round(total * 10.0, 2)


def _fit_tile(img, w, h, bg=(122, 122, 122)):
    im = img.convert('RGBA')
    canvas = Image.new('RGBA', im.size, bg + (255,))
    canvas.alpha_composite(im)
    rgb = canvas.convert('RGB')
    rgb.thumbnail((w, h), Image.Resampling.LANCZOS)
    out = Image.new('RGB', (w, h), bg)
    out.paste(rgb, ((w - rgb.width) // 2, (h - rgb.height) // 2))
    return out


def build_critic_sheet(tiles, out_path, *, title='', cols=4, tile_size=(384, 448), bg=(122, 122, 122)):
    """Build a crisp, labeled contact sheet PNG from [(label, Image_or_Path), ...]."""
    tw, th = tile_size
    hdr = 28
    top_bar = 34 if title else 0
    rows = max(1, (len(tiles) + cols - 1) // cols)
    sheet = Image.new('RGB', (cols * tw, top_bar + rows * (th + hdr)), (34, 34, 38))
    draw = ImageDraw.Draw(sheet)
    if title:
        draw.rectangle([0, 0, sheet.width, top_bar], fill=(20, 20, 24))
        draw.text((10, 9), title, fill=(240, 240, 244))
    for idx, (label, src) in enumerate(tiles):
        r, c = divmod(idx, cols)
        x0, y0 = c * tw, top_bar + r * (th + hdr)
        draw.rectangle([x0, y0, x0 + tw, y0 + hdr], fill=(26, 26, 30))
        draw.text((x0 + 8, y0 + 7), str(label)[:46], fill=(235, 235, 240))
        im = src if isinstance(src, Image.Image) else Image.open(src)
        sheet.paste(_fit_tile(im, tw, th, bg=bg), (x0, y0 + hdr))
    Path(out_path).parent.mkdir(parents=True, exist_ok=True)
    sheet.save(out_path)
    return Path(out_path)


def _extract_model_text(raw_json):
    """Extract the final model text payload from `gemini-api generate --stream=false -o json`."""
    doc = json.loads(raw_json)
    chunks = []
    for step in doc.get('steps', []):
        if step.get('type') == 'model_output':
            for item in step.get('content', []):
                if item.get('type') == 'text' and item.get('text'):
                    chunks.append(item['text'])
    if not chunks:
        raise RuntimeError(f'gemini-api returned no model_output text (status={doc.get("status")})')
    return ''.join(chunks).strip(), doc.get('usage')


def _call_gemini_structured(prompt, image_paths, schema, *, model=DEFAULT_MODEL, thinking_level=DEFAULT_THINKING, timeout=240):
    body = {
        'generation_config': {'thinking_level': thinking_level},
        'response_format': {
            'type': 'text',
            'mime_type': 'application/json',
            'schema': schema,
        },
        'store': False,
    }
    cmd = [
        'gemini-api', 'generate',
        '-m', model,
        '--stream=false',
        '--system', SYSTEM_INSTRUCTION,
        '--body', json.dumps(body),
        '-o', 'json',
    ]
    for p in image_paths:
        cmd += ['-i', str(p)]
    cmd.append(prompt)

    r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    if r.returncode != 0:
        raise RuntimeError(f'gemini-api failed (rc={r.returncode}): {r.stderr[-1200:] or r.stdout[-1200:]}')
    text, usage = _extract_model_text(r.stdout)
    return json.loads(text), usage


def build_score_prompt(character_id, archetype='', focus_notes='', has_refs=False):
    parts = [
        f'Evaluate this 3D splat render contact sheet for character "{character_id}".',
    ]
    if archetype:
        parts.append(f'Archetype: {archetype}.')
    if focus_notes:
        parts.append(f'Specific inspection focus: {focus_notes}')
    if has_refs:
        parts.append('The first attached image(s) are the canonical 2D concept reference(s); the last attached image is the 3D splat render sheet to grade.')
    else:
        parts.append('The sheet includes the reference portrait (when available) alongside multi-angle renders and a tight face close-up.')
    parts.append(
        'Score each rubric axis from 1 to 10 (decimals allowed, e.g. 6.5): '
        'face_identity_score (35% weight), coherence_sealed_score (30% weight), art_style_shading_score (15%), '
        'multiview_consistency_score (10%), hands_silhouette_score (10%), plus overall_game_ready_score. '
        'List any fatal_flaws (empty if none), top_3_defects (concrete visual locations), strengths, and a 2-sentence verdict_summary.'
    )
    return ' '.join(parts)


def score_candidate(sheet_path, character_id, *, archetype='', focus_notes='', ref_paths=(),
                    model=DEFAULT_MODEL, thinking_level=DEFAULT_THINKING, emit_prompt_only=False):
    refs = [Path(p) for p in ref_paths if p and Path(p).exists()]
    imgs = refs + [Path(sheet_path)]
    prompt = build_score_prompt(character_id, archetype, focus_notes, has_refs=bool(refs))
    if emit_prompt_only:
        return {
            'mode': 'prompt_only',
            'model': model,
            'thinking_level': thinking_level,
            'system_instruction': SYSTEM_INSTRUCTION,
            'inputs': [str(p) for p in imgs],
            'prompt': prompt,
            'schema': SCORE_SCHEMA,
        }
    parsed, usage = _call_gemini_structured(prompt, imgs, SCORE_SCHEMA, model=model, thinking_level=thinking_level)
    parsed['weighted_composite_100'] = weighted_composite(parsed)
    parsed['model'] = model
    parsed['thinking_level'] = thinking_level
    parsed['sheet'] = str(sheet_path)
    if usage:
        parsed['usage'] = usage
    return parsed


def deterministic_swap(character_id, label_a, label_b, seed=None):
    """Deterministically choose whether A goes on LEFT or RIGHT to eliminate order bias in blind A/B."""
    key = f'{character_id}|{label_a}|{label_b}|{seed if seed is not None else 0}'.encode()
    digest = hashlib.sha256(key).digest()
    return (digest[0] & 1) == 1


def compare_candidates(sheet_a, sheet_b, label_a, label_b, character_id, *, archetype='', focus_notes='',
                       ref_paths=(), seed=None, model=DEFAULT_MODEL, thinking_level=DEFAULT_THINKING,
                       emit_prompt_only=False):
    """Run a randomized blind pairwise A/B visual critic comparison and un-blind the winner."""
    swapped = deterministic_swap(character_id, label_a, label_b, seed=seed)
    left_path, right_path = (Path(sheet_b), Path(sheet_a)) if swapped else (Path(sheet_a), Path(sheet_b))
    left_label, right_label = (label_b, label_a) if swapped else (label_a, label_b)

    refs = [Path(p) for p in ref_paths if p and Path(p).exists()]
    imgs = refs + [left_path, right_path]
    prompt = (
        f'Blind A/B comparison for character "{character_id}" ({archetype or "fantasy RPG character"}). '
        f'{"Focus: " + focus_notes + " " if focus_notes else ""}'
        f'{"The first " + str(len(refs)) + " image(s) are canonical 2D concept references. " if refs else ""}'
        'The second-to-last image is CANDIDATE LEFT; the final image is CANDIDATE RIGHT. '
        'Compare LEFT vs RIGHT strictly on: (1) Face & identity fidelity (highest priority — forgive minor limb drift if face is cleaner), '
        '(2) Sealed coherence (watertight unified character beats noisy/wispy/holey detail), (3) Art style & shading integrity, '
        'and (4) 360-degree consistency. Pick LEFT, RIGHT, or TIE per axis and overall, rate each 1-10, and list concrete weaknesses of each.'
    )
    if emit_prompt_only:
        return {
            'mode': 'prompt_only',
            'swapped': swapped,
            'left_label': left_label,
            'right_label': right_label,
            'inputs': [str(p) for p in imgs],
            'prompt': prompt,
            'schema': COMPARE_SCHEMA,
        }
    raw, usage = _call_gemini_structured(prompt, imgs, COMPARE_SCHEMA, model=model, thinking_level=thinking_level)

    def unblind(side):
        if side == 'LEFT':
            return left_label
        if side == 'RIGHT':
            return right_label
        return 'TIE'

    out = {
        'character_id': character_id,
        'label_a': label_a,
        'label_b': label_b,
        'blind_left': left_label,
        'blind_right': right_label,
        'winner_overall': unblind(raw['winner_overall']),
        'winner_face_identity': unblind(raw['winner_face_identity']),
        'winner_sealed_coherence': unblind(raw['winner_sealed_coherence']),
        'winner_art_style': unblind(raw['winner_art_style']),
        'winner_multiview': unblind(raw['winner_multiview']),
        'margin': raw['margin'],
        'scores': {
            left_label: raw['left_score_10'],
            right_label: raw['right_score_10'],
        },
        'weaknesses': {
            left_label: raw['left_weaknesses'],
            right_label: raw['right_weaknesses'],
        },
        'reasoning': raw['reasoning'],
        'model': model,
        'thinking_level': thinking_level,
    }
    if usage:
        out['usage'] = usage
    return out


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest='cmd', required=True)

    p_sc = sub.add_parser('score', help='Grade one candidate render contact sheet')
    p_sc.add_argument('sheet', type=Path)
    p_sc.add_argument('--character', required=True)
    p_sc.add_argument('--archetype', default='')
    p_sc.add_argument('--focus', default='')
    p_sc.add_argument('--ref', action='append', default=[], type=Path)
    p_sc.add_argument('--model', default=DEFAULT_MODEL)
    p_sc.add_argument('--thinking-level', default=DEFAULT_THINKING)
    p_sc.add_argument('--emit-prompt-only', action='store_true')
    p_sc.add_argument('--out', type=Path)

    p_cmp = sub.add_parser('compare', help='Blind pairwise A/B visual critic comparison')
    p_cmp.add_argument('sheet_a', type=Path)
    p_cmp.add_argument('sheet_b', type=Path)
    p_cmp.add_argument('--label-a', required=True)
    p_cmp.add_argument('--label-b', required=True)
    p_cmp.add_argument('--character', required=True)
    p_cmp.add_argument('--archetype', default='')
    p_cmp.add_argument('--focus', default='')
    p_cmp.add_argument('--ref', action='append', default=[], type=Path)
    p_cmp.add_argument('--seed', type=int, default=0)
    p_cmp.add_argument('--model', default=DEFAULT_MODEL)
    p_cmp.add_argument('--thinking-level', default=DEFAULT_THINKING)
    p_cmp.add_argument('--emit-prompt-only', action='store_true')
    p_cmp.add_argument('--out', type=Path)

    a = ap.parse_args()
    if a.cmd == 'score':
        res = score_candidate(
            a.sheet, a.character, archetype=a.archetype, focus_notes=a.focus, ref_paths=a.ref,
            model=a.model, thinking_level=a.thinking_level, emit_prompt_only=a.emit_prompt_only,
        )
    else:
        res = compare_candidates(
            a.sheet_a, a.sheet_b, a.label_a, a.label_b, a.character,
            archetype=a.archetype, focus_notes=a.focus, ref_paths=a.ref, seed=a.seed,
            model=a.model, thinking_level=a.thinking_level, emit_prompt_only=a.emit_prompt_only,
        )
    text = json.dumps(res, indent=2) + '\n'
    if a.out:
        a.out.parent.mkdir(parents=True, exist_ok=True)
        a.out.write_text(text)
    print(text)


if __name__ == '__main__':
    main()
