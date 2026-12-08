// Package proxyfit fits parahuman body sliders so the proxy's silhouette matches the silhouettes of a
// generated turnaround. The mesh comes from the Node worker for every candidate; everything else
// (silhouette rasterisation, scoring, the search) is here.
package proxyfit

import "math/bits"

// Size is the edge length in pixels of every silhouette mask. At the guide's framing one pixel is
// about 5 mm, which is finer than any slider step, and a multiple of 64 keeps rows word-aligned.
const Size = 384

const rowWords = Size / 64

// Mask is a Size x Size bitmap, one bit per pixel, row-major with x increasing from bit 0.
type Mask struct {
	bits [Size * rowWords]uint64
}

// Set marks pixel (x, y); out-of-range coordinates are ignored.
func (m *Mask) Set(x, y int) {
	if x < 0 || y < 0 || x >= Size || y >= Size {
		return
	}
	m.bits[y*rowWords+x>>6] |= 1 << (uint(x) & 63)
}

// Get reports whether pixel (x, y) is set.
func (m *Mask) Get(x, y int) bool {
	if x < 0 || y < 0 || x >= Size || y >= Size {
		return false
	}
	return m.bits[y*rowWords+x>>6]&(1<<(uint(x)&63)) != 0
}

// Count returns the number of set pixels.
func (m *Mask) Count() int {
	n := 0
	for _, w := range m.bits {
		n += bits.OnesCount64(w)
	}
	return n
}

// rowCount returns the number of set pixels in row y.
func (m *Mask) rowCount(y int) int {
	n := 0
	for _, w := range m.bits[y*rowWords : (y+1)*rowWords] {
		n += bits.OnesCount64(w)
	}
	return n
}

// And returns the pixels set in both masks.
func (m *Mask) And(o *Mask) *Mask {
	out := &Mask{}
	for i := range m.bits {
		out.bits[i] = m.bits[i] & o.bits[i]
	}
	return out
}

// AndNot returns the pixels set in m but not in o.
func (m *Mask) AndNot(o *Mask) *Mask {
	out := &Mask{}
	for i := range m.bits {
		out.bits[i] = m.bits[i] &^ o.bits[i]
	}
	return out
}

// Or returns the pixels set in either mask.
func (m *Mask) Or(o *Mask) *Mask {
	out := &Mask{}
	for i := range m.bits {
		out.bits[i] = m.bits[i] | o.bits[i]
	}
	return out
}

// Rows returns the pixels of m in rows lo <= y < hi.
func (m *Mask) Rows(lo, hi int) *Mask {
	out := &Mask{}
	lo, hi = max(lo, 0), min(hi, Size)
	if lo < hi {
		copy(out.bits[lo*rowWords:hi*rowWords], m.bits[lo*rowWords:hi*rowWords])
	}
	return out
}

// shiftX returns m moved dx pixels along x (positive moves towards larger x); pixels leaving the frame are dropped.
func (m *Mask) shiftX(dx int) *Mask {
	if dx == 0 {
		c := *m
		return &c
	}
	out := &Mask{}
	for y := 0; y < Size; y++ {
		src := m.bits[y*rowWords : (y+1)*rowWords]
		dst := out.bits[y*rowWords : (y+1)*rowWords]
		if dx > 0 {
			words, rem := dx>>6, uint(dx)&63
			for i := rowWords - 1; i >= words; i-- {
				v := src[i-words] << rem
				if rem != 0 && i-words-1 >= 0 {
					v |= src[i-words-1] >> (64 - rem)
				}
				dst[i] = v
			}
		} else {
			words, rem := (-dx)>>6, uint(-dx)&63
			for i := 0; i+words < rowWords; i++ {
				v := src[i+words] >> rem
				if rem != 0 && i+words+1 < rowWords {
					v |= src[i+words+1] << (64 - rem)
				}
				dst[i] = v
			}
		}
	}
	return out
}

// Dilate grows the mask by n pixels of 4-neighbour distance.
func (m *Mask) Dilate(n int) *Mask {
	cur := *m
	for it := 0; it < n; it++ {
		next := cur.Or(cur.shiftX(1)).Or(cur.shiftX(-1))
		for y := 0; y < Size; y++ {
			for w := 0; w < rowWords; w++ {
				if y > 0 {
					next.bits[y*rowWords+w] |= cur.bits[(y-1)*rowWords+w]
				}
				if y < Size-1 {
					next.bits[y*rowWords+w] |= cur.bits[(y+1)*rowWords+w]
				}
			}
		}
		cur = *next
	}
	return &cur
}

// rowBounds returns the first and one-past-last non-empty rows, or (0, 0) for an empty mask.
func (m *Mask) rowBounds() (int, int) {
	lo, hi := -1, 0
	for y := 0; y < Size; y++ {
		for _, w := range m.bits[y*rowWords : (y+1)*rowWords] {
			if w != 0 {
				if lo < 0 {
					lo = y
				}
				hi = y + 1
				break
			}
		}
	}
	if lo < 0 {
		return 0, 0
	}
	return lo, hi
}

// bestIoU slides mesh over art by every offset within search pixels and returns the best
// intersection-over-union. A mesh pixel p is compared with art pixel p + (dx, dy).
// artArea(dy) gives the art area the mesh is compared against at that vertical offset: the whole art
// for a whole-figure comparison, or the art inside a row band that moves with the mesh.
func bestIoU(art, mesh *Mask, search int, artArea func(dy int) int) float64 {
	meshArea := mesh.Count()
	y0, y1 := mesh.rowBounds()
	best := 0.0
	for dx := -search; dx <= search; dx++ {
		shifted := mesh.shiftX(dx)
		for dy := -search; dy <= search; dy++ {
			inter := 0
			for y := max(y0, -dy); y < min(y1, Size-dy); y++ {
				a := art.bits[(y+dy)*rowWords : (y+dy+1)*rowWords]
				g := shifted.bits[y*rowWords : (y+1)*rowWords]
				for w := 0; w < rowWords; w++ {
					inter += bits.OnesCount64(a[w] & g[w])
				}
			}
			union := meshArea + artArea(dy) - inter
			if union < 1 {
				union = 1
			}
			if v := float64(inter) / float64(union); v > best {
				best = v
			}
		}
	}
	return best
}
