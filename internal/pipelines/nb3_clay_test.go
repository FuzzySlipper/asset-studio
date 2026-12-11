package pipelines

import "testing"

func TestParseOrbitBankBackend(t *testing.T) {
	// Default stays h3
	b, opts := parseOrbitBankBackend(nil, nil)
	if b != "h3" || opts.Views != 8 || opts.ImageSize != "2K" {
		t.Fatalf("unexpected defaults: backend=%q opts=%+v", b, opts)
	}

	// ExtraArgs CLI flags
	b, opts = parseOrbitBankBackend(nil, []string{
		"--backend", "nb3-clay",
		"--views=12",
		"--image-size", "4K",
		"--concept", "concept_front.png",
		"--style-ref", "style_a.png,style_b.png",
		"--prompt", "pixel-faceted retro RPG",
	})
	if b != "nb3-clay" || opts.Views != 12 || opts.ImageSize != "4K" || opts.ConceptPath != "concept_front.png" || opts.Prompt != "pixel-faceted retro RPG" || len(opts.StyleRefs) != 2 || opts.StyleRefs[0] != "style_a.png" || opts.StyleRefs[1] != "style_b.png" {
		t.Fatalf("unexpected parsed flags: backend=%q opts=%+v", b, opts)
	}

	// Args JSON map (from Hub API)
	b, opts = parseOrbitBankBackend(map[string]any{
		"backend":   "nb3-clay",
		"views":     float64(12),
		"imageSize": "2K",
		"styleRefs": []any{"ref1.png"},
	}, nil)
	if b != "nb3-clay" || opts.Views != 12 || opts.ImageSize != "2K" || len(opts.StyleRefs) != 1 || opts.StyleRefs[0] != "ref1.png" {
		t.Fatalf("unexpected parsed map args: backend=%q opts=%+v", b, opts)
	}
}
