package proxyfit

import (
	"math"
	"sync"
)

// Camera is one orthographic guide camera, as written to orbit/guide/guide.json.
type Camera struct {
	Frame       int        `json:"frame"`
	YawDeg      float64    `json:"yaw_deg"`
	Location    [3]float64 `json:"location"`
	Right       [3]float64 `json:"right"`
	Up          [3]float64 `json:"up"`
	OrthoScale  float64    `json:"ortho_scale"`
	Depth16File string     `json:"depth16_file"`
}

func dot(a [3]float64, x, y, z float64) float64 { return a[0]*x + a[1]*y + a[2]*z }

// project maps a world point to mask pixel coordinates, using the guide kernel's convention
// (u = (p.right - loc.right)/ortho + 0.5, v = 0.5 - (p.up - loc.up)/ortho) scaled to Size.
func (c *Camera) project(x, y, z float64) (float64, float64) {
	u := (dot(c.Right, x, y, z)-dot(c.Right, c.Location[0], c.Location[1], c.Location[2]))/c.OrthoScale + 0.5
	v := 0.5 - (dot(c.Up, x, y, z)-dot(c.Up, c.Location[0], c.Location[1], c.Location[2]))/c.OrthoScale
	return u * Size, v * Size
}

// Silhouette rasterises triangles into a mask: a pixel is set when its centre lies in or on a triangle.
// keep, when non-nil, selects which triangles to draw.
func Silhouette(positions []float32, indices []uint32, cam *Camera, keep []bool) *Mask {
	n := len(positions) / 3
	px := make([]float64, n)
	py := make([]float64, n)
	for i := 0; i < n; i++ {
		px[i], py[i] = cam.project(float64(positions[i*3]), float64(positions[i*3+1]), float64(positions[i*3+2]))
	}
	m := &Mask{}
	for t := 0; t+2 < len(indices); t += 3 {
		if keep != nil && !keep[t/3] {
			continue
		}
		a, b, c := indices[t], indices[t+1], indices[t+2]
		ax, ay, bx, by, cx, cy := px[a], py[a], px[b], py[b], px[c], py[c]
		area := (bx-ax)*(cy-ay) - (by-ay)*(cx-ax)
		if area == 0 {
			continue
		}
		x0 := max(int(math.Floor(min(ax, bx, cx)-0.5)), 0)
		x1 := min(int(math.Ceil(max(ax, bx, cx)-0.5)), Size-1)
		y0 := max(int(math.Floor(min(ay, by, cy)-0.5)), 0)
		y1 := min(int(math.Ceil(max(ay, by, cy)-0.5)), Size-1)
		for y := y0; y <= y1; y++ {
			qy := float64(y) + 0.5
			for x := x0; x <= x1; x++ {
				qx := float64(x) + 0.5
				w0 := (bx-ax)*(qy-ay) - (by-ay)*(qx-ax)
				w1 := (cx-bx)*(qy-by) - (cy-by)*(qx-bx)
				w2 := (ax-cx)*(qy-cy) - (ay-cy)*(qx-cx)
				if (w0 >= 0 && w1 >= 0 && w2 >= 0) || (w0 <= 0 && w1 <= 0 && w2 <= 0) {
					m.Set(x, y)
				}
			}
		}
	}
	return m
}

// Terms are the parts of the fit score, each an intersection-over-union in [0, 1].
type Terms struct {
	Figure float64 `json:"figure"` // whole figure without arms, at one best offset
	Head   float64 `json:"head"`   // above the chin line, at its own best offset
	Torso  float64 `json:"torso"`  // chin line to hip line
	Legs   float64 `json:"legs"`   // below the hip line
	Arms   float64 `json:"arms"`   // inside the arm region, nearly unshifted
}

// Overlap describes how art and proxy silhouettes line up with no offset at all, arms included.
// This is what the texture bake sees, since it projects views without shifting them.
type Overlap struct {
	IoU            float64 `json:"iou"`
	ArtOffMesh     float64 `json:"art_off_mesh"`     // fraction of art pixels with no mesh behind them
	MeshWithoutArt float64 `json:"mesh_without_art"` // fraction of mesh pixels with no art in front
}

// View holds what is fixed for one turnaround view: its camera, the art silhouette and the regions
// worked out once from the starting proxy.
type View struct {
	Cam     Camera
	Art     *Mask // full art silhouette
	armZone *Mask // dilated arms of the starting proxy
	body    *Mask // art outside the arm zone
	arms    *Mask // art inside the arm zone
	chinRow int
	hipRow  int
	prefix  [Size + 1]int // prefix[y] = body pixels in rows < y
}

// NewView prepares a view. armZone is the region where arm pose, not build, decides the silhouette;
// chinRow and hipRow split the figure into head, torso and leg bands.
func NewView(cam Camera, art, armZone *Mask, chinRow, hipRow int) *View {
	v := &View{Cam: cam, Art: art, armZone: armZone, chinRow: min(max(chinRow, 0), Size), hipRow: min(max(hipRow, 0), Size)}
	if v.hipRow < v.chinRow {
		v.hipRow = v.chinRow
	}
	v.body = art.AndNot(armZone)
	v.arms = art.And(armZone)
	for y := 0; y < Size; y++ {
		v.prefix[y+1] = v.prefix[y] + v.body.rowCount(y)
	}
	return v
}

func (v *View) bodyRows(lo, hi int) int {
	return v.prefix[min(max(hi, 0), Size)] - v.prefix[min(max(lo, 0), Size)]
}

// Search distances in mask pixels. Body regions may slide a long way, because where the turnaround
// puts a body part is not something a slider can change; arms get almost none, because the generated
// arms follow the proxy's pose closely and the bake does not shift views.
const (
	bodySearch = 14
	armSearch  = 3
)

// Score compares a candidate proxy silhouette with the view's art.
func (v *View) Score(mesh *Mask) Terms {
	body := mesh.AndNot(v.armZone)
	bodyArea := v.body.Count()
	t := Terms{
		Figure: bestIoU(v.body, body, bodySearch, func(int) int { return bodyArea }),
	}
	band := func(lo, hi int) float64 {
		return bestIoU(v.body, body.Rows(lo, hi), bodySearch, func(dy int) int { return v.bodyRows(lo+dy, hi+dy) })
	}
	t.Head = band(0, v.chinRow)
	t.Torso = band(v.chinRow, v.hipRow)
	t.Legs = band(v.hipRow, Size)
	armArea := v.arms.Count()
	t.Arms = bestIoU(v.arms, mesh.And(v.armZone), armSearch, func(int) int { return armArea })
	return t
}

// Unshifted measures art against mesh exactly as projected.
func (v *View) Unshifted(mesh *Mask) Overlap {
	inter := v.Art.And(mesh).Count()
	art, m := v.Art.Count(), mesh.Count()
	div := func(a, b int) float64 {
		if b == 0 {
			return 0
		}
		return float64(a) / float64(b)
	}
	return Overlap{IoU: div(inter, art+m-inter), ArtOffMesh: div(art-inter, art), MeshWithoutArt: div(m-inter, m)}
}

// Scorer scores one mesh against every view of a turnaround.
type Scorer struct {
	Views []*View
}

// Score rasterises the mesh at every view and returns the mean terms and mean unshifted overlap.
func (s *Scorer) Score(positions []float32, indices []uint32) (Terms, Overlap) {
	terms := make([]Terms, len(s.Views))
	overlaps := make([]Overlap, len(s.Views))
	var wg sync.WaitGroup
	for i, v := range s.Views {
		wg.Add(1)
		go func() {
			defer wg.Done()
			sil := Silhouette(positions, indices, &v.Cam, nil)
			terms[i] = v.Score(sil)
			overlaps[i] = v.Unshifted(sil)
		}()
	}
	wg.Wait()
	var t Terms
	var o Overlap
	n := float64(max(len(s.Views), 1))
	for i := range terms {
		t.Figure += terms[i].Figure / n
		t.Head += terms[i].Head / n
		t.Torso += terms[i].Torso / n
		t.Legs += terms[i].Legs / n
		t.Arms += terms[i].Arms / n
		o.IoU += overlaps[i].IoU / n
		o.ArtOffMesh += overlaps[i].ArtOffMesh / n
		o.MeshWithoutArt += overlaps[i].MeshWithoutArt / n
	}
	return t, o
}
