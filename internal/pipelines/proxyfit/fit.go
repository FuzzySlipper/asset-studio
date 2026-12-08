package proxyfit

import (
	"context"
	"fmt"
	"math"
)

// Range is the allowed span of one slider.
type Range struct {
	Min float64 `json:"min"`
	Max float64 `json:"max"`
}

// Group is a set of sliders fitted together against one weighting of the score terms.
type Group struct {
	Name      string
	Sliders   []string
	ArmWeight float64 // weight of the arm term; 0 keeps arm overlap out of this group's decisions
}

// DefaultGroups returns the slider groups in fitting order.
//
// Body sliders are fitted with the arm term switched off. With it on, the search narrows the shoulders
// to drag the arms towards where the art drew them, which is a pose difference and not the art's build.
// Arm sliders are fitted afterwards with the arm term on at full weight, together with the portrait
// stance's arm angles ("pose." ids, see stage.go): the art tends to draw a thicker arm with the same
// top edge, so the arm has to drop as it thickens or the gain below is cancelled by overshoot above.
// At a weight of 0.2 the arm term lost to the regulariser and the arms stayed thin.
func DefaultGroups() []Group {
	return []Group{
		{Name: "body", Sliders: []string{
			"body.muscle", "body.heroicMuscle", "body.fat", "body.proportions",
			"body.shoulderWidth", "body.chestWidth", "body.chestDepth", "body.waistWidth", "body.hipWidth", "body.hipDepth",
			"body.belly", "body.glutes", "body.shoulderSlope", "body.waistHeight", "body.pectorals", "body.lats", "body.stomachTone",
			"body.neckGirth", "frame.neckLength", "frame.headSize", "frame.legLength", "frame.torsoLength",
			"body.legGirth", "body.thighGirth", "body.kneeGirth", "body.calfGirth", "body.ankleGirth",
			"body.thighMuscle", "body.calfMuscle", "body.legFat", "body.legValgus", "body.footSize",
		}},
		{Name: "arms", ArmWeight: 1.0, Sliders: []string{
			"pose.arms", "pose.forearms",
			"body.armGirth", "body.upperArmMuscle", "body.forearmMuscle", "body.deltoids", "body.armFat",
			"body.wristGirth", "body.handSize", "frame.armLength", "frame.upperArmLength", "frame.forearmLength",
		}},
	}
}

// Options tune the search.
type Options struct {
	Groups  []Group
	Steps   []float64 // step sizes as fractions of each slider's range, coarse to fine
	Reg     float64   // penalty weight on squared normalised distance from the starting value
	MinGain float64   // a move is kept only if it improves the objective by more than this
}

// DefaultOptions returns the settings the bare-body measurements were made with.
func DefaultOptions() Options {
	return Options{Groups: DefaultGroups(), Steps: []float64{0.2, 0.1, 0.05}, Reg: 0.01, MinGain: 1e-4}
}

// Evaluator builds the proxy for a set of slider values and scores it.
type Evaluator func(ctx context.Context, values map[string]float64) (Terms, Overlap, error)

// Change is one slider the fit moved.
type Change struct {
	ID     string  `json:"id"`
	Start  float64 `json:"start"`
	Fitted float64 `json:"fitted"`
}

// Result is the outcome of a fit.
type Result struct {
	Start         map[string]float64 `json:"start"`
	Fitted        map[string]float64 `json:"fitted"`
	Changed       []Change           `json:"changed"`
	Skipped       []string           `json:"skipped,omitempty"` // requested sliders the worker does not expose as ranges
	TermsBefore   Terms              `json:"terms_before"`
	TermsAfter    Terms              `json:"terms_after"`
	OverlapBefore Overlap            `json:"overlap_before"`
	OverlapAfter  Overlap            `json:"overlap_after"`
	Evaluations   int                `json:"evaluations"`
}

func objective(t Terms, armWeight float64) float64 {
	return 0.4*t.Figure + 0.2*(t.Head+t.Torso+t.Legs) + armWeight*t.Arms
}

// Fit runs coordinate descent over each slider group in turn: every slider is tried one step either
// way and the move is kept if the objective improves, at successively smaller steps.
// start gives the current value of every slider that may be fitted and ranges its limits; sliders named
// in a group but missing from either are skipped and reported.
func Fit(ctx context.Context, eval Evaluator, start map[string]float64, ranges map[string]Range, opts Options, progress func(frac float64, msg string)) (*Result, error) {
	if progress == nil {
		progress = func(float64, string) {}
	}
	res := &Result{Start: map[string]float64{}, Fitted: map[string]float64{}}
	var active []Group
	total := 0
	for _, g := range opts.Groups {
		ag := Group{Name: g.Name, ArmWeight: g.ArmWeight}
		for _, id := range g.Sliders {
			r, okR := ranges[id]
			v, okV := start[id]
			if !okR || !okV || r.Max <= r.Min {
				res.Skipped = append(res.Skipped, id)
				continue
			}
			ag.Sliders = append(ag.Sliders, id)
			res.Start[id] = v
			res.Fitted[id] = v
		}
		if len(ag.Sliders) > 0 {
			active = append(active, ag)
			total += 1 + 2*len(ag.Sliders)*len(opts.Steps)
		}
	}
	if len(active) == 0 {
		return nil, fmt.Errorf("proxyfit: none of the requested sliders are available")
	}

	values := res.Fitted
	penalty := func(v map[string]float64) float64 {
		p := 0.0
		for id, s := range res.Start {
			d := (v[id] - s) / (ranges[id].Max - ranges[id].Min)
			p += d * d
		}
		return opts.Reg * p
	}
	measure := func(v map[string]float64) (Terms, Overlap, error) {
		if err := ctx.Err(); err != nil {
			return Terms{}, Overlap{}, err
		}
		res.Evaluations++
		return eval(ctx, v)
	}

	var terms Terms
	var overlap Overlap
	for gi, g := range active {
		t, o, err := measure(values)
		if err != nil {
			return nil, err
		}
		if gi == 0 {
			res.TermsBefore, res.OverlapBefore = t, o
		}
		terms, overlap = t, o
		best := objective(t, g.ArmWeight) - penalty(values)
		for _, frac := range opts.Steps {
			moved := 0
			for _, id := range g.Sliders {
				r := ranges[id]
				step := frac * (r.Max - r.Min)
				orig := values[id]
				for _, d := range []float64{-step, step} {
					cand := math.Round(min(max(orig+d, r.Min), r.Max)*1e4) / 1e4
					if math.Abs(cand-orig) < 1e-9 {
						continue
					}
					trial := make(map[string]float64, len(values))
					for k, v := range values {
						trial[k] = v
					}
					trial[id] = cand
					t, o, err := measure(trial)
					if err != nil {
						return nil, err
					}
					if score := objective(t, g.ArmWeight) - penalty(trial); score > best+opts.MinGain {
						best, terms, overlap = score, t, o
						values[id] = cand
						moved++
					}
				}
			}
			progress(float64(res.Evaluations)/float64(total), fmt.Sprintf("%s sliders, step %.2f: %d moved, objective %.4f", g.Name, frac, moved, best))
		}
	}
	res.TermsAfter, res.OverlapAfter = terms, overlap
	for _, g := range active {
		for _, id := range g.Sliders {
			if math.Abs(values[id]-res.Start[id]) > 1e-9 {
				res.Changed = append(res.Changed, Change{ID: id, Start: res.Start[id], Fitted: values[id]})
			}
		}
	}
	return res, nil
}
