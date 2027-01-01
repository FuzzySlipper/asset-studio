package main

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/workers/nodeworker"
)

// ── Data Contracts (aligned with packages/motion/src/authoring/bank-schemas.ts) ──────────────

type motionBankLodPreset struct {
	Triangles       int      `json:"triangles,omitempty"`
	Picture         int      `json:"picture,omitempty"`
	CleanFace       *bool    `json:"cleanFace,omitempty"`
	KeepCoveredAuto *bool    `json:"keepCoveredAuto,omitempty"`
	KeepCovered     []string `json:"keepCovered,omitempty"`
	PlainFar        *bool    `json:"plainFar,omitempty"`
}

type motionBankLodConfig struct {
	Near *motionBankLodPreset `json:"near,omitempty"`
	Far  *motionBankLodPreset `json:"far,omitempty"`
}

type motionBankPackRef struct {
	ID      string   `json:"id"`
	Path    string   `json:"path,omitempty"`
	OutFile string   `json:"outFile,omitempty"`
	Only    []string `json:"only,omitempty"`
}

func (r *motionBankPackRef) UnmarshalJSON(data []byte) error {
	var s string
	if err := json.Unmarshal(data, &s); err == nil {
		r.ID = strings.TrimSpace(s)
		return nil
	}
	type alias motionBankPackRef
	var a alias
	if err := json.Unmarshal(data, &a); err != nil {
		return err
	}
	*r = motionBankPackRef(a)
	return nil
}

type motionBankFrameSpec struct {
	Description   string              `json:"description,omitempty"`
	ReferenceGlb  string              `json:"referenceGlb,omitempty"`
	ReferenceBody string              `json:"referenceBody,omitempty"`
	HeightM       float64             `json:"heightM,omitempty"`
	Packs         []motionBankPackRef `json:"packs"`
}

type motionBankBodySpec struct {
	Frame       string `json:"frame"`
	Recipe      string `json:"recipe,omitempty"`
	Model       string `json:"model,omitempty"`
	Far         string `json:"far,omitempty"`
	License     string `json:"license,omitempty"`
	Attribution string `json:"attribution,omitempty"`
}

type motionBankActivitySpec struct {
	Description string            `json:"description,omitempty"`
	Mode        string            `json:"mode"` // loop | oneshot | station | locomotion | pose
	Clip        string            `json:"clip,omitempty"`
	InClip      string            `json:"inClip,omitempty"`
	LoopClip    string            `json:"loopClip,omitempty"`
	AckClip     string            `json:"ackClip,omitempty"`
	OutClip     string            `json:"outClip,omitempty"`
	Station     string            `json:"station,omitempty"`
	Props       map[string]string `json:"props,omitempty"`
	HubIn       string            `json:"hubIn,omitempty"`
	HubOut      string            `json:"hubOut,omitempty"`
	BlendSec    *float64          `json:"blendSec,omitempty"`
	Locomotion  map[string]any    `json:"locomotion,omitempty"`
	Morphs      map[string]any    `json:"morphs,omitempty"`
	HandIntents []map[string]any  `json:"handIntents,omitempty"`
	Tags        []string          `json:"tags,omitempty"`
}

type motionBankSpec struct {
	Schema        string                            `json:"schema"`
	ID            string                            `json:"id"`
	Version       string                            `json:"version"`
	Title         string                            `json:"title,omitempty"`
	Description   string                            `json:"description,omitempty"`
	Rig           string                            `json:"rig,omitempty"`
	FPS           float64                           `json:"fps,omitempty"`
	LOD           *motionBankLodConfig              `json:"lod,omitempty"`
	Frames        map[string]motionBankFrameSpec    `json:"frames"`
	Bodies        map[string]motionBankBodySpec     `json:"bodies,omitempty"`
	Cast          map[string]string                 `json:"cast,omitempty"`
	Activities    map[string]motionBankActivitySpec `json:"activities"`
	Interactions  map[string]map[string]any         `json:"interactions,omitempty"`
}

// ── Built Runtime Manifest (`motion-bank-runtime/1`) ─────────────────────────────────────────

type runtimeFootContactSpan struct {
	StartSec         float64 `json:"startSec"`
	EndSec           float64 `json:"endSec"`
	StartNorm        float64 `json:"startNorm"`
	EndNorm          float64 `json:"endNorm"`
	Zone             string  `json:"zone,omitempty"`
	MaxSlideMmPerSec float64 `json:"maxSlideMmPerSec,omitempty"`
}

type runtimeFootContacts struct {
	Left  []runtimeFootContactSpan `json:"left"`
	Right []runtimeFootContactSpan `json:"right"`
}

type runtimeInterruptWindow struct {
	Phase    string  `json:"phase"`
	StartSec float64 `json:"startSec"`
	EndSec   float64 `json:"endSec"`
	Priority string  `json:"priority,omitempty"`
	Policy   string  `json:"policy,omitempty"`
}

type runtimeClipEntry struct {
	PackID           string                   `json:"packId"`
	Glb              string                   `json:"glb"`
	DurationSec      float64                  `json:"durationSec"`
	Loop             bool                     `json:"loop"`
	StrideM          float64                  `json:"strideM,omitempty"`
	FootContacts     *runtimeFootContacts     `json:"footContacts,omitempty"`
	InterruptWindows []runtimeInterruptWindow `json:"interruptWindows,omitempty"`
	HubIn            string                   `json:"hubIn,omitempty"`
	HubOut           string                   `json:"hubOut,omitempty"`
	StationID        string                   `json:"stationId,omitempty"`
	MorphTargets     []string                 `json:"morphTargets,omitempty"`
	AuditStatus      string                   `json:"auditStatus,omitempty"`
}

type runtimePropSocket struct {
	Position [3]float64 `json:"position"`
	Rotation [4]float64 `json:"rotation"`
	Scale    float64    `json:"scale"`
}

type runtimePropSocketEntry struct {
	Hand              string                 `json:"hand"`
	AttachBone        string                 `json:"attachBone"`
	Preset            string                 `json:"preset,omitempty"`
	PropGlb           string                 `json:"propGlb,omitempty"`
	Role              string                 `json:"role,omitempty"`
	Socket            runtimePropSocket      `json:"socket"`
	FingerQuaternions map[string][4]float64  `json:"fingerQuaternions,omitempty"`
	FitScore          float64                `json:"fitScore,omitempty"`
	WeaponRigPath     string                 `json:"weaponRigPath,omitempty"`
}

type runtimeFramePackEntry struct {
	PackID  string   `json:"packId"`
	Glb     string   `json:"glb"`
	Marks   string   `json:"marks,omitempty"`
	License string   `json:"license"`
	Clips   []string `json:"clips"`
}

type runtimeFrameEntry struct {
	RigSignature string                            `json:"rigSignature"`
	ReferenceGlb string                            `json:"referenceGlb"`
	HeightM      float64                           `json:"heightM,omitempty"`
	ClipPacks    []runtimeFramePackEntry           `json:"clipPacks"`
	Clips        map[string]runtimeClipEntry       `json:"clips"`
	Props        map[string]runtimePropSocketEntry `json:"props"`
}

type runtimeBodyEntry struct {
	Frame       string `json:"frame"`
	NearGlb     string `json:"nearGlb"`
	FarGlb      string `json:"farGlb,omitempty"`
	License     string `json:"license"`
	Attribution string `json:"attribution,omitempty"`
}

type runtimeStationEntry struct {
	ID                 string            `json:"id"`
	Label              string            `json:"label,omitempty"`
	WorkSurfaceHeightM float64           `json:"workSurfaceHeightM,omitempty"`
	SeatHeightM        float64           `json:"seatHeightM,omitempty"`
	HubIn              string            `json:"hubIn,omitempty"`
	HubOut             string            `json:"hubOut,omitempty"`
	StandOrigin        []float64         `json:"standOrigin,omitempty"`
	Props              map[string]string `json:"props,omitempty"`
}

type runtimeProvenanceEntry struct {
	Asset       string `json:"asset"`
	Kind        string `json:"kind"` // body | pack | seed | prop
	Source      string `json:"source"`
	License     string `json:"license,omitempty"`
	Attribution string `json:"attribution,omitempty"`
}

type motionBankRuntimeManifest struct {
	Schema       string                            `json:"schema"`
	BankID       string                            `json:"bankId"`
	Version      string                            `json:"version"`
	BuiltAt      string                            `json:"builtAt"`
	Rig          string                            `json:"rig"`
	FPS          float64                           `json:"fps"`
	Frames       map[string]runtimeFrameEntry      `json:"frames"`
	Bodies       map[string]runtimeBodyEntry       `json:"bodies"`
	Cast         map[string]string                 `json:"cast"`
	Stations     map[string]runtimeStationEntry    `json:"stations"`
	Activities   map[string]motionBankActivitySpec `json:"activities"`
	Interactions map[string]map[string]any         `json:"interactions"`
	Provenance   []runtimeProvenanceEntry          `json:"provenance"`
}

type bankPackBuildSummary struct {
	FrameID    string   `json:"frameId"`
	PackID     string   `json:"packId"`
	PackPath   string   `json:"packPath"`
	OutGlb     string   `json:"outGlb"`
	Status     string   `json:"status"` // PASS | WARN | FAIL | PLANNED | CACHED
	OK         bool     `json:"ok"`
	ClipCount  int      `json:"clipCount"`
	Cached     int      `json:"cached"`
	ElapsedSec float64  `json:"elapsedSec"`
	Errors     []string `json:"errors,omitempty"`
}

type bankBodyBuildSummary struct {
	BodyID       string  `json:"bodyId"`
	FrameID      string  `json:"frameId"`
	NearGlb      string  `json:"nearGlb"`
	FarGlb       string  `json:"farGlb,omitempty"`
	RigSignature string  `json:"rigSignature,omitempty"`
	Status       string  `json:"status"` // BUILT | CACHED | EXTERNAL | PLANNED
	ElapsedSec   float64 `json:"elapsedSec"`
}

type bankBuildReport struct {
	Schema          string                 `json:"schema"`
	BankID          string                 `json:"bankId"`
	BankPath        string                 `json:"bankPath"`
	OutDir          string                 `json:"outDir"`
	Rig             string                 `json:"rig"`
	FPS             float64                `json:"fps"`
	MotionsOnly     bool                   `json:"motionsOnly,omitempty"`
	DryRun          bool                   `json:"dryRun,omitempty"`
	OK              bool                   `json:"ok"`
	ElapsedSec      float64                `json:"elapsedSec"`
	RuntimeManifest string                 `json:"runtimeManifest,omitempty"`
	LicensesFile    string                 `json:"licensesFile,omitempty"`
	Bodies          []bankBodyBuildSummary `json:"bodies,omitempty"`
	Packs           []bankPackBuildSummary `json:"packs"`
	Warnings        []string               `json:"warnings,omitempty"`
	Errors          []string               `json:"errors,omitempty"`
}

// ── Bank Validation ──────────────────────────────────────────────────────────────────────────

func validateMotionBankGo(b *motionBankSpec) []string {
	var errs []string
	if b.Schema != "motion-bank/1" {
		errs = append(errs, fmt.Sprintf("expected schema \"motion-bank/1\", got %q", b.Schema))
	}
	if strings.TrimSpace(b.ID) == "" {
		errs = append(errs, "bank requires non-empty \"id\"")
	}
	if strings.TrimSpace(b.Version) == "" {
		errs = append(errs, "bank requires non-empty \"version\"")
	}
	if b.Rig != "" && b.Rig != "ue5-core-82" && b.Rig != "ue5-fps-72" && b.Rig != "mpfb-123" && b.Rig != "mpfb-57-fps" && b.Rig != "mixamo-22" {
		errs = append(errs, fmt.Sprintf("unsupported rig %q", b.Rig))
	}
	if len(b.Frames) == 0 {
		errs = append(errs, "frames must be a non-empty object")
	}
	for fid, f := range b.Frames {
		if strings.TrimSpace(f.ReferenceGlb) == "" && strings.TrimSpace(f.ReferenceBody) == "" {
			errs = append(errs, fmt.Sprintf("frames.%s requires referenceGlb or referenceBody", fid))
		}
		if len(f.Packs) == 0 {
			errs = append(errs, fmt.Sprintf("frames.%s.packs must be non-empty", fid))
		}
		seen := map[string]bool{}
		for i, p := range f.Packs {
			if strings.TrimSpace(p.ID) == "" {
				errs = append(errs, fmt.Sprintf("frames.%s.packs[%d].id is required", fid, i))
			} else if seen[p.ID] {
				errs = append(errs, fmt.Sprintf("frames.%s.packs[%d] duplicates pack id %q", fid, i, p.ID))
			} else {
				seen[p.ID] = true
			}
		}
	}
	for bid, body := range b.Bodies {
		if _, ok := b.Frames[body.Frame]; !ok {
			errs = append(errs, fmt.Sprintf("bodies.%s.frame references unknown frame %q", bid, body.Frame))
		}
		if strings.TrimSpace(body.Recipe) == "" && strings.TrimSpace(body.Model) == "" {
			errs = append(errs, fmt.Sprintf("bodies.%s requires recipe or model", bid))
		}
	}
	for fid, f := range b.Frames {
		if f.ReferenceBody != "" {
			body, ok := b.Bodies[f.ReferenceBody]
			if !ok {
				errs = append(errs, fmt.Sprintf("frames.%s.referenceBody references unknown body %q", fid, f.ReferenceBody))
			} else if body.Frame != fid {
				errs = append(errs, fmt.Sprintf("frames.%s.referenceBody %q belongs to frame %q", fid, f.ReferenceBody, body.Frame))
			}
		}
	}
	for cname, bid := range b.Cast {
		if _, ok := b.Bodies[bid]; !ok {
			errs = append(errs, fmt.Sprintf("cast.%s references unknown body %q", cname, bid))
		}
	}
	if len(b.Activities) == 0 {
		errs = append(errs, "activities must be a non-empty object")
	}
	for aid, a := range b.Activities {
		switch a.Mode {
		case "loop", "oneshot", "locomotion", "pose":
			if strings.TrimSpace(a.Clip) == "" {
				errs = append(errs, fmt.Sprintf("activities.%s (mode=%s) requires clip", aid, a.Mode))
			}
		case "station":
			if strings.TrimSpace(a.LoopClip) == "" && strings.TrimSpace(a.Clip) == "" {
				errs = append(errs, fmt.Sprintf("activities.%s (mode=station) requires loopClip or clip", aid))
			}
		default:
			errs = append(errs, fmt.Sprintf("activities.%s has invalid mode %q", aid, a.Mode))
		}
	}
	for iid, inter := range b.Interactions {
		gAct, _ := inter["giverActivity"].(string)
		rAct, _ := inter["receiverActivity"].(string)
		if _, ok := b.Activities[gAct]; !ok {
			errs = append(errs, fmt.Sprintf("interactions.%s.giverActivity references unknown activity %q", iid, gAct))
		}
		if _, ok := b.Activities[rAct]; !ok {
			errs = append(errs, fmt.Sprintf("interactions.%s.receiverActivity references unknown activity %q", iid, rAct))
		}
		if refAct, ok := inter["refuseActivity"].(string); ok && refAct != "" {
			if _, ok := b.Activities[refAct]; !ok {
				errs = append(errs, fmt.Sprintf("interactions.%s.refuseActivity references unknown activity %q", iid, refAct))
			}
		}
	}
	sort.Strings(errs)
	return errs
}

// ── Pure-Go GLB Metadata & Rest-Skeleton Signature (`sameFrame`) Inspector ───────────────────

type glbInspectResult struct {
	RigSignature  string
	JointCount    int
	JointNames    []string
	ClipDurations map[string]float64
	MorphTargets  []string
}

type gltfMinimalDoc struct {
	Nodes []struct {
		Name        string    `json:"name"`
		Children    []int     `json:"children"`
		Translation []float64 `json:"translation"`
		Rotation    []float64 `json:"rotation"`
		Scale       []float64 `json:"scale"`
		Matrix      []float64 `json:"matrix"`
	} `json:"nodes"`
	Skins []struct {
		Joints              []int `json:"joints"`
		InverseBindMatrices *int  `json:"inverseBindMatrices"`
	} `json:"skins"`
	Meshes []struct {
		Extras struct {
			TargetNames []string `json:"targetNames"`
		} `json:"extras"`
	} `json:"meshes"`
	Accessors []struct {
		BufferView    *int      `json:"bufferView"`
		ByteOffset    int       `json:"byteOffset"`
		ComponentType int       `json:"componentType"`
		Count         int       `json:"count"`
		Type          string    `json:"type"`
		Max           []float64 `json:"max"`
	} `json:"accessors"`
	BufferViews []struct {
		ByteOffset int `json:"byteOffset"`
		ByteLength int `json:"byteLength"`
		ByteStride int `json:"byteStride"`
	} `json:"bufferViews"`
	Animations []struct {
		Name     string `json:"name"`
		Samplers []struct {
			Input int `json:"input"`
		} `json:"samplers"`
	} `json:"animations"`
}

// composeRigLocalMatrix matches Rusty Engine's `render_model::compose_rig_local_matrix`
// (column-major TRS: scale, then rotation [x,y,z,w], then translation).
func composeRigLocalMatrix(t [3]float64, r [4]float64, s [3]float64) [16]float64 {
	x, y, z, w := r[0], r[1], r[2], r[3]
	x2, y2, z2 := x+x, y+y, z+z
	xx, xy, xz := x*x2, x*y2, x*z2
	yy, yz, zz := y*y2, y*z2, z*z2
	wx, wy, wz := w*x2, w*y2, w*z2
	sx, sy, sz := s[0], s[1], s[2]
	return [16]float64{
		(1.0 - (yy + zz)) * sx, (xy + wz) * sx, (xz - wy) * sx, 0.0,
		(xy - wz) * sy, (1.0 - (xx + zz)) * sy, (yz + wx) * sy, 0.0,
		(xz + wy) * sz, (yz - wx) * sz, (1.0 - (xx + yy)) * sz, 0.0,
		t[0], t[1], t[2], 1.0,
	}
}

func decomposeRigLocalMatrix(m []float64) ([3]float64, [4]float64, [3]float64) {
	t := [3]float64{m[12], m[13], m[14]}
	det := m[0]*(m[5]*m[10]-m[6]*m[9]) - m[4]*(m[1]*m[10]-m[2]*m[9]) + m[8]*(m[1]*m[6]-m[2]*m[5])
	if det == 0 {
		return t, [4]float64{0, 0, 0, 1}, [3]float64{1, 1, 1}
	}
	sx := math.Sqrt(m[0]*m[0] + m[1]*m[1] + m[2]*m[2])
	sy := math.Sqrt(m[4]*m[4] + m[5]*m[5] + m[6]*m[6])
	sz := math.Sqrt(m[8]*m[8] + m[9]*m[9] + m[10]*m[10])
	if det < 0 {
		sx = -sx
	}
	if sx == 0 || sy == 0 || sz == 0 {
		return t, [4]float64{0, 0, 0, 1}, [3]float64{1, 1, 1}
	}
	r00, r10, r20 := m[0]/sx, m[1]/sx, m[2]/sx
	r01, r11, r21 := m[4]/sy, m[5]/sy, m[6]/sy
	r02, r12, r22 := m[8]/sz, m[9]/sz, m[10]/sz
	var q [4]float64
	trace := r00 + r11 + r22
	if trace > 0 {
		s := 0.5 / math.Sqrt(trace+1.0)
		q = [4]float64{(r21 - r12) * s, (r02 - r20) * s, (r10 - r01) * s, 0.25 / s}
	} else if r00 > r11 && r00 > r22 {
		s := 2.0 * math.Sqrt(1.0+r00-r11-r22)
		q = [4]float64{0.25 * s, (r01 + r10) / s, (r02 + r20) / s, (r21 - r12) / s}
	} else if r11 > r22 {
		s := 2.0 * math.Sqrt(1.0+r11-r00-r22)
		q = [4]float64{(r01 + r10) / s, 0.25 * s, (r12 + r21) / s, (r02 - r20) / s}
	} else {
		s := 2.0 * math.Sqrt(1.0+r22-r00-r11)
		q = [4]float64{(r02 + r20) / s, (r12 + r21) / s, 0.25 * s, (r10 - r01) / s}
	}
	return t, q, [3]float64{sx, sy, sz}
}

func readInverseBindMatrices(doc *gltfMinimalDoc, binChunk []byte, accIdx *int, count int) [][16]float64 {
	identity := [16]float64{
		1, 0, 0, 0,
		0, 1, 0, 0,
		0, 0, 1, 0,
		0, 0, 0, 1,
	}
	out := make([][16]float64, count)
	for i := range out {
		out[i] = identity
	}
	if accIdx == nil || *accIdx < 0 || *accIdx >= len(doc.Accessors) {
		return out
	}
	acc := doc.Accessors[*accIdx]
	if acc.BufferView == nil || *acc.BufferView < 0 || *acc.BufferView >= len(doc.BufferViews) || acc.ComponentType != 5126 || acc.Type != "MAT4" {
		return out
	}
	bv := doc.BufferViews[*acc.BufferView]
	stride := bv.ByteStride
	if stride == 0 {
		stride = 64
	}
	base := bv.ByteOffset + acc.ByteOffset
	limit := count
	if acc.Count < limit {
		limit = acc.Count
	}
	for i := 0; i < limit; i++ {
		off := base + i*stride
		if off < 0 || off+64 > len(binChunk) {
			break
		}
		var m [16]float64
		for k := 0; k < 16; k++ {
			bits := binary.LittleEndian.Uint32(binChunk[off+k*4 : off+k*4+4])
			m[k] = float64(math.Float32frombits(bits))
		}
		out[i] = m
	}
	return out
}

func inspectGlbMetadata(glbPath string) (*glbInspectResult, error) {
	raw, err := os.ReadFile(glbPath)
	if err != nil {
		return nil, err
	}
	if len(raw) < 28 || binary.LittleEndian.Uint32(raw[0:4]) != 0x46546c67 {
		return nil, fmt.Errorf("%s: not a valid GLB file", glbPath)
	}
	jsonLen := binary.LittleEndian.Uint32(raw[12:16])
	jsonType := binary.LittleEndian.Uint32(raw[16:20])
	if jsonType != 0x4e4f534a || int(20+jsonLen) > len(raw) {
		return nil, fmt.Errorf("%s: invalid GLB JSON chunk", glbPath)
	}
	var doc gltfMinimalDoc
	if err := json.Unmarshal(raw[20:20+jsonLen], &doc); err != nil {
		return nil, fmt.Errorf("%s: parse GLB JSON: %w", glbPath, err)
	}
	var binChunk []byte
	binOff := int(20 + jsonLen)
	if binOff+8 <= len(raw) && binary.LittleEndian.Uint32(raw[binOff+4:binOff+8]) == 0x004e4942 {
		binLen := int(binary.LittleEndian.Uint32(raw[binOff : binOff+4]))
		if binOff+8+binLen <= len(raw) {
			binChunk = raw[binOff+8 : binOff+8+binLen]
		}
	}

	res := &glbInspectResult{
		ClipDurations: map[string]float64{},
	}

	// Build parent map across nodes
	parentOf := make(map[int]int, len(doc.Nodes))
	for pIdx, n := range doc.Nodes {
		for _, cIdx := range n.Children {
			parentOf[cIdx] = pIdx
		}
	}

	// Compute deterministic rest-skeleton signature matching Rusty Engine's `AnimationRigSignature`
	// (`render_model::animation_rig_bind_rest`: sorted by joint id, both `local_rest_matrix` and
	// `inverse_bind_matrix` rounded to millionths (1e-6), skin-joint parent forest only).
	if len(doc.Skins) > 0 && len(doc.Skins[0].Joints) > 0 {
		skin := doc.Skins[0]
		jointNodeSet := make(map[int]string, len(skin.Joints))
		for _, jIdx := range skin.Joints {
			if jIdx >= 0 && jIdx < len(doc.Nodes) && doc.Nodes[jIdx].Name != "" {
				jointNodeSet[jIdx] = doc.Nodes[jIdx].Name
			}
		}
		ibms := readInverseBindMatrices(&doc, binChunk, skin.InverseBindMatrices, len(skin.Joints))
		type sigJoint struct {
			name   string
			parent string
			local  [16]float64
			ibm    [16]float64
		}
		ordered := make([]sigJoint, 0, len(skin.Joints))
		for i, jIdx := range skin.Joints {
			if jIdx < 0 || jIdx >= len(doc.Nodes) {
				continue
			}
			n := doc.Nodes[jIdx]
			if n.Name == "" {
				continue
			}
			res.JointNames = append(res.JointNames, n.Name)
			parentName := ""
			if pIdx, ok := parentOf[jIdx]; ok {
				if pn, inSkin := jointNodeSet[pIdx]; inSkin {
					parentName = pn
				}
			}
			var t [3]float64
			r := [4]float64{0, 0, 0, 1}
			s := [3]float64{1, 1, 1}
			if len(n.Matrix) == 16 {
				t, r, s = decomposeRigLocalMatrix(n.Matrix)
			} else {
				if len(n.Translation) == 3 {
					copy(t[:], n.Translation)
				}
				if len(n.Rotation) == 4 {
					copy(r[:], n.Rotation)
				}
				if len(n.Scale) == 3 {
					copy(s[:], n.Scale)
				}
			}
			ordered = append(ordered, sigJoint{
				name:   n.Name,
				parent: parentName,
				local:  composeRigLocalMatrix(t, r, s),
				ibm:    ibms[i],
			})
		}
		sort.Slice(ordered, func(i, j int) bool { return ordered[i].name < ordered[j].name })
		h := sha256.New()
		h.Write([]byte("rig-sig/2:"))
		for _, j := range ordered {
			fmt.Fprintf(h, "%s|%s|", j.name, j.parent)
			for k := 0; k < 16; k++ {
				fmt.Fprintf(h, "%d,", int64(math.Round(j.local[k]*1_000_000.0)))
			}
			for k := 0; k < 16; k++ {
				fmt.Fprintf(h, "%d,", int64(math.Round(j.ibm[k]*1_000_000.0)))
			}
			h.Write([]byte(";"))
		}
		res.JointCount = len(res.JointNames)
		res.RigSignature = "sha256:" + hex.EncodeToString(h.Sum(nil))[:24]
	}

	// Collect unique morph target names
	seenMorph := map[string]bool{}
	for _, m := range doc.Meshes {
		for _, tn := range m.Extras.TargetNames {
			if tn != "" && !seenMorph[tn] {
				seenMorph[tn] = true
				res.MorphTargets = append(res.MorphTargets, tn)
			}
		}
	}

	// Collect animation durations from sampler input accessor max
	for i, anim := range doc.Animations {
		name := anim.Name
		if name == "" {
			name = fmt.Sprintf("clip_%d", i)
		}
		maxT := 0.0
		for _, sm := range anim.Samplers {
			if sm.Input >= 0 && sm.Input < len(doc.Accessors) && len(doc.Accessors[sm.Input].Max) > 0 {
				if v := doc.Accessors[sm.Input].Max[0]; v > maxT {
					maxT = v
				}
			}
		}
		res.ClipDurations[name] = roundTo(maxT, 1e4)
	}

	return res, nil
}

func roundTo(v, scale float64) float64 {
	r := math.Round(v*scale) / scale
	if r == 0 {
		return 0
	}
	return r
}

// ── CLI: `studio motion build-bank <bank.json>` ──────────────────────────────────────────────

func runMotionBuildBank(args []string) error {
	const usage = `usage: studio motion build-bank <bank.json> --out-dir <dir> [flags]

  Declarative Game Motion Bank builder: validates a motion-bank/1 manifest, optionally exports
  near/far Parahuman bodies, verifies sameFrame rest-skeleton equality across bodies sharing a frame,
  builds per-frame motion-pack/1 clip packs via shared SHA-256 caching, and emits:
    - <out-dir>/bank.runtime.json   (motion-bank-runtime/1 consolidated index for RustyWorlds / RustyEngine)
    - <out-dir>/LICENSES.md         (optional provenance & attribution summary)
    - <out-dir>/bank-report.json    (build scoreboard & diagnostics)

  Flags:
    --out-dir DIR                Output directory (required unless --dry-run)
    --cache-dir DIR              Optional incremental cache directory (default: <out-dir>/.bank-cache)
    --report-path FILE           Optional build report JSON path (default: <out-dir>/bank-report.json; pass "none" to omit)
    --reference-rig char.glb     Fallback fitted character GLB for frames without an explicit referenceGlb/recipe
    --motions-only               Skip body GLB export/LOD stages (build clip packs & runtime manifest only)
    --jobs N                     Max parallel body exports (default: auto min(4, bodies, CPUs); 1 = sequential)
    --only pack[,frame:pack]     Build only selected packs (comma-separated packId or frameId:packId)
    --force                      Bypass incremental SHA-256 caches
    --dry-run                    Validate bank and print build plan without executing
    --host colab|gpu-lab|local   Remote host override for kimodo / capture clips
    --colab-session NAME         Colab CLI session name when --host colab (default: motion-gpu)
    --colab-host ALIAS           SSH alias for capture when --host colab (default: colab-bake)
    --critique                   Render clean 2x2 critique MP4 + prompt.md for built clips
    --library index.json         Custom motion-seed-library/1 index path
    --json                       Emit structured JSON bank-report/1

  Pipeline front door: docs/motion/PIPELINE.md`
	if len(args) == 0 || isHelpFlag(args[0]) {
		fmt.Println(usage)
		return nil
	}

	takes := map[string]bool{}
	for _, k := range []string{
		"out-dir", "cache-dir", "report-path", "reference-rig", "jobs", "only", "host", "colab-host", "colab-session", "library",
	} {
		takes["--"+k], takes["-"+k] = true, true
	}
	flags, pos := splitFlagsAndPositionals(args, takes)
	fs := flag.NewFlagSet("motion build-bank", flag.ExitOnError)

	repoRoot := findRepoRoot()
	outDirFlag := fs.String("out-dir", "", "Output directory")
	cacheDirFlag := fs.String("cache-dir", "", "Optional incremental cache directory (default: <out-dir>/.bank-cache)")
	reportPathFlag := fs.String("report-path", "", "Optional bank-report.json output path (default: <out-dir>/bank-report.json; pass \"none\" to omit)")
	refRigFlag := fs.String("reference-rig", "", "Fallback fitted character GLB")
	motionsOnly := fs.Bool("motions-only", false, "Skip body GLB export/LOD stages")
	jobsFlag := fs.Int("jobs", 0, "Max parallel body exports (0 = auto min(4, bodies, CPUs); 1 = sequential)")
	onlyFlag := fs.String("only", "", "Comma-separated packId or frameId:packId filters")
	force := fs.Bool("force", false, "Bypass incremental SHA-256 caches")
	dryRun := fs.Bool("dry-run", false, "Validate & plan without executing")
	hostOverride := fs.String("host", "", "Remote host override for kimodo/capture clips")
	colabHost := fs.String("colab-host", "colab-bake", "SSH alias when --host colab")
	colabSession := fs.String("colab-session", "motion-gpu", "Colab CLI session name when --host colab")
	wantCritique := fs.Bool("critique", false, "Render 2x2 critique MP4 + prompt.md for built clips")
	libPath := fs.String("library", defaultSeedLibraryPath(repoRoot), "Golden Seed Library index.json path")
	asJSON := fs.Bool("json", false, "Emit JSON report")
	_ = fs.Parse(flags)

	if len(pos) != 1 {
		return fmt.Errorf("motion build-bank: expected one <bank.json> path\n\n%s", usage)
	}
	report, err := executeMotionBuildBank(motionBuildBankOpts{
		BankPath:     pos[0],
		OutDir:       *outDirFlag,
		CacheDir:     *cacheDirFlag,
		ReportPath:   *reportPathFlag,
		ReferenceRig: *refRigFlag,
		MotionsOnly:  *motionsOnly,
		Jobs:         *jobsFlag,
		Only:         *onlyFlag,
		Force:        *force,
		DryRun:       *dryRun,
		HostOverride: *hostOverride,
		ColabHost:    *colabHost,
		ColabSession: *colabSession,
		WantCritique: *wantCritique,
		LibraryPath:  *libPath,
		Quiet:        *asJSON,
	})
	if err != nil {
		return err
	}
	if *asJSON {
		if err := writeJSON(report); err != nil {
			return err
		}
	} else {
		printBankBuildReport(report)
	}
	if !report.OK {
		return fmt.Errorf("motion build-bank %q failed (%d error(s))", report.BankID, len(report.Errors))
	}
	return nil
}

type motionBuildBankOpts struct {
	BankPath     string
	OutDir       string
	CacheDir     string
	ReportPath   string
	ReferenceRig string
	MotionsOnly  bool
	Jobs         int
	Only         string
	Force        bool
	DryRun       bool
	HostOverride string
	ColabHost    string
	ColabSession string
	WantCritique bool
	LibraryPath  string
	Quiet        bool
}

type resolvedBankPack struct {
	FrameID  string
	Ref      motionBankPackRef
	PackPath string
	Pack     motionPackSpec
	OutRel   string
	MarksRel string
	Licenses []string
}

func executeMotionBuildBank(opts motionBuildBankOpts) (*bankBuildReport, error) {
	repoRoot := findRepoRoot()
	if strings.TrimSpace(opts.LibraryPath) == "" {
		opts.LibraryPath = defaultSeedLibraryPath(repoRoot)
	}
	bankAbs, err := filepath.Abs(opts.BankPath)
	if err != nil {
		return nil, err
	}
	bankDir := filepath.Dir(bankAbs)
	rawBank, err := os.ReadFile(bankAbs)
	if err != nil {
		return nil, fmt.Errorf("motion build-bank: read %s: %w", bankAbs, err)
	}
	var bank motionBankSpec
	if err := json.Unmarshal(rawBank, &bank); err != nil {
		return nil, fmt.Errorf("motion build-bank: parse %s: %w", bankAbs, err)
	}
	if valErrs := validateMotionBankGo(&bank); len(valErrs) > 0 {
		return nil, fmt.Errorf("motion build-bank: invalid bank %s:\n  - %s", bankAbs, strings.Join(valErrs, "\n  - "))
	}

	outDir := strings.TrimSpace(opts.OutDir)
	if outDir == "" {
		if opts.DryRun {
			outDir = filepath.Join(repoRoot, "local", "motion-banks", bank.ID)
		} else {
			return nil, fmt.Errorf("motion build-bank: --out-dir DIR is required")
		}
	}
	outAbs, err := filepath.Abs(outDir)
	if err != nil {
		return nil, err
	}

	rigProfile := bank.Rig
	if rigProfile == "" {
		rigProfile = "ue5-core-82"
	}
	fps := bank.FPS
	if fps <= 0 {
		fps = 30
	}

	// Load Golden Seed Library (packs, seeds, stations)
	libDoc, libErr := loadSeedLibrary(opts.LibraryPath)
	seedByID := map[string]motionSeedEntry{}
	packEntryByID := map[string]motionSeedPackEntry{}
	stationEntryByID := map[string]motionSeedStationEntry{}
	if libErr == nil && libDoc != nil {
		for _, s := range libDoc.Seeds {
			seedByID[s.ID] = s
		}
		for _, p := range libDoc.Packs {
			packEntryByID[p.ID] = p
		}
		for _, st := range libDoc.Stations {
			stationEntryByID[st.ID] = st
		}
	}

	// Optional --only filter
	onlySet := map[string]bool{}
	if strings.TrimSpace(opts.Only) != "" {
		for _, tok := range strings.Split(opts.Only, ",") {
			t := strings.TrimSpace(tok)
			if t != "" {
				onlySet[t] = true
			}
		}
	}
	packSelected := func(frameID, packID string) bool {
		if len(onlySet) == 0 {
			return true
		}
		return onlySet[packID] || onlySet[frameID+":"+packID]
	}

	// ── Pre-flight Stage 1: Resolve packs & collect lightweight provenance notes ─────────────
	var provenance []runtimeProvenanceEntry
	seenProv := map[string]bool{}
	addProv := func(p runtimeProvenanceEntry) {
		key := p.Kind + "|" + p.Asset + "|" + p.Source
		if seenProv[key] {
			return
		}
		seenProv[key] = true
		provenance = append(provenance, p)
	}

	bodyIDs := sortedKeysMap(bank.Bodies)
	for _, bid := range bodyIDs {
		body := bank.Bodies[bid]
		lic := strings.TrimSpace(body.License)
		attr := strings.TrimSpace(body.Attribution)
		if lic == "" && strings.TrimSpace(body.Recipe) != "" {
			lic = "Apache-2.0"
			if attr == "" {
				attr = "Asset Studio Parahuman"
			}
		}
		src := body.Recipe
		if src == "" {
			src = body.Model
		}
		addProv(runtimeProvenanceEntry{
			Asset:       "body:" + bid,
			Kind:        "body",
			Source:      src,
			License:     lic,
			Attribution: attr,
		})
	}

	frameIDs := sortedKeysMap(bank.Frames)
	var resolvedPacks []resolvedBankPack
	for _, fid := range frameIDs {
		f := bank.Frames[fid]
		for _, pref := range f.Packs {
			if !packSelected(fid, pref.ID) {
				continue
			}
			var packPath string
			if strings.TrimSpace(pref.Path) != "" {
				packPath = resolvePathRelOrRepo(pref.Path, bankDir, repoRoot)
			} else if libPack, ok := packEntryByID[pref.ID]; ok {
				packPath = resolvePathRelOrRepo(libPack.Path, filepath.Dir(opts.LibraryPath), repoRoot)
			} else {
				return nil, fmt.Errorf("motion build-bank: frame %q pack %q not found in seed library and has no explicit path", fid, pref.ID)
			}
			rawPack, err := os.ReadFile(packPath)
			if err != nil {
				return nil, fmt.Errorf("motion build-bank: read pack %s: %w", packPath, err)
			}
			var pack motionPackSpec
			if err := json.Unmarshal(rawPack, &pack); err != nil {
				return nil, fmt.Errorf("motion build-bank: parse pack %s: %w", packPath, err)
			}
			if valErrs := validateMotionPackGo(&pack); len(valErrs) > 0 {
				return nil, fmt.Errorf("motion build-bank: invalid pack %s:\n  - %s", packPath, strings.Join(valErrs, "\n  - "))
			}

			packLicSet := map[string]bool{}
			for _, clip := range pack.Clips {
				lic, attr, srcDesc := resolveClipLicense(clip, seedByID, filepath.Dir(packPath), repoRoot)
				if lic != "" {
					packLicSet[lic] = true
				}
				kind := "seed"
				assetName := clip.Source.SeedID
				if assetName == "" {
					kind = "pack"
					assetName = pack.ID + "/" + clip.ID
				}
				addProv(runtimeProvenanceEntry{
					Asset:       assetName,
					Kind:        kind,
					Source:      srcDesc,
					License:     lic,
					Attribution: attr,
				})
			}
			var packLics []string
			for l := range packLicSet {
				packLics = append(packLics, l)
			}
			sort.Strings(packLics)

			outRel := strings.TrimSpace(pref.OutFile)
			if outRel == "" {
				outRel = filepath.ToSlash(filepath.Join("motions", fmt.Sprintf("%s-%s.glb", fid, pack.ID)))
			}
			marksRel := strings.TrimSuffix(outRel, ".glb") + ".marks.json"
			resolvedPacks = append(resolvedPacks, resolvedBankPack{
				FrameID:  fid,
				Ref:      pref,
				PackPath: packPath,
				Pack:     pack,
				OutRel:   outRel,
				MarksRel: marksRel,
				Licenses: packLics,
			})
		}
	}

	startTime := time.Now()
	report := &bankBuildReport{
		Schema:      "motion-bank-report/1",
		BankID:      bank.ID,
		BankPath:    bankAbs,
		OutDir:      outAbs,
		Rig:         rigProfile,
		FPS:         fps,
		MotionsOnly: opts.MotionsOnly,
		DryRun:      opts.DryRun,
		OK:          true,
	}

	// Dry-run returns early after validation & pack resolution
	if opts.DryRun {
		for _, bid := range bodyIDs {
			b := bank.Bodies[bid]
			nearRel := b.Model
			if nearRel == "" {
				nearRel = bid + ".glb"
			}
			farRel := b.Far
			if farRel == "" && b.Recipe != "" {
				farRel = bid + "-far.glb"
			}
			status := "PLANNED"
			if opts.MotionsOnly || b.Recipe == "" {
				status = "EXTERNAL"
			}
			report.Bodies = append(report.Bodies, bankBodyBuildSummary{
				BodyID:  bid,
				FrameID: b.Frame,
				NearGlb: nearRel,
				FarGlb:  farRel,
				Status:  status,
			})
		}
		for _, rp := range resolvedPacks {
			report.Packs = append(report.Packs, bankPackBuildSummary{
				FrameID:   rp.FrameID,
				PackID:    rp.Pack.ID,
				PackPath:  rp.PackPath,
				OutGlb:    rp.OutRel,
				Status:    "PLANNED",
				OK:        true,
				ClipCount: len(rp.Pack.Clips),
			})
		}
		report.ElapsedSec = round2(time.Since(startTime).Seconds())
		return report, nil
	}

	if err := os.MkdirAll(outAbs, 0o755); err != nil {
		return nil, err
	}
	cacheRoot := filepath.Join(outAbs, ".bank-cache")
	if strings.TrimSpace(opts.CacheDir) != "" {
		absCache, err := filepath.Abs(strings.TrimSpace(opts.CacheDir))
		if err != nil {
			return nil, err
		}
		cacheRoot = absCache
	}
	if err := os.MkdirAll(cacheRoot, 0o755); err != nil {
		return nil, err
	}

	// Share ONE persistent node-worker across body exports & all pack builds!
	worker := nodeworker.New(repoRoot)
	defer func() { _ = worker.Close() }()

	// ── Stage 2: Optional Body Export (Near + Far LOD) & `sameFrame` Rest-Skeleton Check ─────
	runtimeBodies := map[string]runtimeBodyEntry{}
	bodyNearAbs := map[string]string{}
	frameRigSig := map[string]string{}
	frameRefBodyName := map[string]string{}

	type bankBodyPlan struct {
		bodyID     string
		spec       motionBankBodySpec
		nearRel    string
		farRel     string
		nearAbs    string
		farAbs     string
		lic        string
		recipeAbs  string
		status     string
		needsBuild bool
		elapsedSec float64
		err        error
	}

	plans := make([]bankBodyPlan, len(bodyIDs))
	var uncachedIndices []int
	for i, bid := range bodyIDs {
		b := bank.Bodies[bid]
		nearRel := b.Model
		if nearRel == "" {
			nearRel = bid + ".glb"
		}
		farRel := b.Far
		if farRel == "" && b.Recipe != "" && !opts.MotionsOnly {
			farRel = bid + "-far.glb"
		}
		lic := strings.TrimSpace(b.License)
		if lic == "" && b.Recipe != "" {
			lic = "Apache-2.0"
		}
		nearAbs := filepath.Join(outAbs, filepath.FromSlash(nearRel))
		farAbs := ""
		if farRel != "" {
			farAbs = filepath.Join(outAbs, filepath.FromSlash(farRel))
		}
		plan := bankBodyPlan{
			bodyID:  bid,
			spec:    b,
			nearRel: nearRel,
			farRel:  farRel,
			nearAbs: nearAbs,
			farAbs:  farAbs,
			lic:     lic,
			status:  "EXTERNAL",
		}
		if !opts.MotionsOnly && strings.TrimSpace(b.Recipe) != "" {
			plan.recipeAbs = resolvePathRelOrRepo(b.Recipe, bankDir, repoRoot)
			cached, cerr := isBankBodyLodCached(bid, plan.recipeAbs, nearAbs, farAbs, cacheRoot, rigProfile, bank.LOD, opts.Force)
			if cerr != nil {
				return nil, fmt.Errorf("motion build-bank: export body %q: %w", bid, cerr)
			}
			if cached {
				plan.status = "CACHED"
			} else {
				plan.needsBuild = true
				uncachedIndices = append(uncachedIndices, i)
			}
			bodyNearAbs[bid] = nearAbs
		} else if strings.TrimSpace(b.Model) != "" {
			candOut := filepath.Join(outAbs, filepath.FromSlash(b.Model))
			candRel := resolvePathRelOrRepo(b.Model, bankDir, repoRoot)
			if _, err := os.Stat(candOut); err == nil {
				bodyNearAbs[bid] = candOut
			} else if _, err := os.Stat(candRel); err == nil {
				bodyNearAbs[bid] = candRel
			}
		}
		plans[i] = plan
	}

	if len(uncachedIndices) > 0 {
		numWorkers := resolveBankBodyJobs(opts.Jobs, len(uncachedIndices), runtime.NumCPU())
		if numWorkers <= 1 {
			for _, idx := range uncachedIndices {
				p := &plans[idx]
				t0 := time.Now()
				cached, err := exportBankBodyLod(worker, p.bodyID, p.recipeAbs, p.nearAbs, p.farAbs, cacheRoot, rigProfile, bank.LOD, opts.Force)
				p.elapsedSec = round2(time.Since(t0).Seconds())
				if err != nil {
					p.err = err
					break
				}
				if cached {
					p.status = "CACHED"
				} else {
					p.status = "BUILT"
				}
			}
		} else {
			jobCh := make(chan int, len(uncachedIndices))
			for _, idx := range uncachedIndices {
				jobCh <- idx
			}
			close(jobCh)
			var wg sync.WaitGroup
			for wIdx := 0; wIdx < numWorkers; wIdx++ {
				wg.Add(1)
				go func(slot int) {
					defer wg.Done()
					w := worker
					if slot > 0 {
						w = nodeworker.New(repoRoot)
						defer func() { _ = w.Close() }()
					}
					for idx := range jobCh {
						p := &plans[idx]
						t0 := time.Now()
						cached, err := exportBankBodyLod(w, p.bodyID, p.recipeAbs, p.nearAbs, p.farAbs, cacheRoot, rigProfile, bank.LOD, opts.Force)
						p.elapsedSec = round2(time.Since(t0).Seconds())
						if err != nil {
							p.err = err
							continue
						}
						if cached {
							p.status = "CACHED"
						} else {
							p.status = "BUILT"
						}
					}
				}(wIdx)
			}
			wg.Wait()
		}
	}

	for i := range plans {
		p := &plans[i]
		if p.err != nil {
			return nil, fmt.Errorf("motion build-bank: export body %q: %w", p.bodyID, p.err)
		}
		bid := p.bodyID
		b := p.spec
		var sig string
		if nearPath := bodyNearAbs[bid]; nearPath != "" {
			meta, err := inspectGlbMetadata(nearPath)
			if err != nil {
				return nil, fmt.Errorf("motion build-bank: inspect body %q (%s): %w", bid, nearPath, err)
			}
			sig = meta.RigSignature
			if prev, exists := frameRigSig[b.Frame]; exists && prev != "" && sig != "" && prev != sig {
				return nil, fmt.Errorf(
					"motion build-bank: sameFrame rest-skeleton mismatch on frame %q: body %q (%s) != body %q (%s)",
					b.Frame, bid, sig, frameRefBodyName[b.Frame], prev,
				)
			}
			if sig != "" && frameRigSig[b.Frame] == "" {
				frameRigSig[b.Frame] = sig
				frameRefBodyName[b.Frame] = bid
			}
			if p.farAbs != "" {
				if _, err := os.Stat(p.farAbs); err == nil {
					farMeta, ferr := inspectGlbMetadata(p.farAbs)
					if ferr != nil {
						return nil, fmt.Errorf("motion build-bank: inspect far body %q (%s): %w", bid, p.farAbs, ferr)
					}
					if sig != "" && farMeta.RigSignature != "" && farMeta.RigSignature != sig {
						return nil, fmt.Errorf(
							"motion build-bank: near/far LOD rest-skeleton mismatch on body %q: near (%s) != far (%s)",
							bid, sig, farMeta.RigSignature,
						)
					}
				}
			}
		}

		runtimeBodies[bid] = runtimeBodyEntry{
			Frame:       b.Frame,
			NearGlb:     filepath.ToSlash(p.nearRel),
			FarGlb:      filepath.ToSlash(p.farRel),
			License:     nonEmptyOrDash(p.lic),
			Attribution: b.Attribution,
		}
		report.Bodies = append(report.Bodies, bankBodyBuildSummary{
			BodyID:       bid,
			FrameID:      b.Frame,
			NearGlb:      filepath.ToSlash(p.nearRel),
			FarGlb:       filepath.ToSlash(p.farRel),
			RigSignature: sig,
			Status:       p.status,
			ElapsedSec:   p.elapsedSec,
		})
	}

	// Resolve canonical reference GLB for each frame
	var fallbackRefAbs string
	if strings.TrimSpace(opts.ReferenceRig) != "" {
		abs, err := filepath.Abs(strings.TrimSpace(opts.ReferenceRig))
		if err != nil {
			return nil, err
		}
		if _, err := os.Stat(abs); err != nil {
			return nil, fmt.Errorf("motion build-bank: --reference-rig %s: %w", abs, err)
		}
		fallbackRefAbs = abs
	}

	frameRefAbs := map[string]string{}
	frameRefJointCount := map[string]int{}
	runtimeFrames := map[string]runtimeFrameEntry{}
	for _, fid := range frameIDs {
		f := bank.Frames[fid]
		var refAbs string
		if f.ReferenceGlb != "" {
			cand := resolvePathRelOrRepo(f.ReferenceGlb, bankDir, repoRoot)
			if _, err := os.Stat(cand); err == nil {
				refAbs = cand
			}
		}
		if refAbs == "" && f.ReferenceBody != "" && bodyNearAbs[f.ReferenceBody] != "" {
			refAbs = bodyNearAbs[f.ReferenceBody]
		}
		if refAbs == "" && fallbackRefAbs != "" {
			refAbs = fallbackRefAbs
		}
		if refAbs != "" {
			meta, err := inspectGlbMetadata(refAbs)
			if err != nil {
				return nil, fmt.Errorf("motion build-bank: inspect frame %q reference GLB %s: %w", fid, refAbs, err)
			}
			if prev := frameRigSig[fid]; prev != "" && meta.RigSignature != "" && prev != meta.RigSignature {
				return nil, fmt.Errorf("motion build-bank: frame %q referenceGlb signature (%s) disagrees with bodies (%s)", fid, meta.RigSignature, prev)
			}
			if meta.RigSignature != "" {
				frameRigSig[fid] = meta.RigSignature
				frameRefJointCount[fid] = meta.JointCount
			}
		}
		frameRefAbs[fid] = refAbs

		refDisplay := f.ReferenceGlb
		if refDisplay == "" && f.ReferenceBody != "" {
			if rb, ok := runtimeBodies[f.ReferenceBody]; ok {
				refDisplay = rb.NearGlb
			}
		}
		if refDisplay == "" && refAbs != "" {
			refDisplay = filepath.Base(refAbs)
		}
		runtimeFrames[fid] = runtimeFrameEntry{
			RigSignature: frameRigSig[fid],
			ReferenceGlb: filepath.ToSlash(refDisplay),
			HeightM:      f.HeightM,
			ClipPacks:    []runtimeFramePackEntry{},
			Clips:        map[string]runtimeClipEntry{},
			Props:        map[string]runtimePropSocketEntry{},
		}
	}

	// ── Stage 3: Build every (frame, pack) & extract runtime clip/prop/marks metadata ────────
	stationsUsed := map[string]bool{}
	for _, a := range bank.Activities {
		if a.Station != "" && a.Station != "none" {
			stationsUsed[a.Station] = true
		}
	}

	for _, rp := range resolvedPacks {
		packStart := time.Now()
		packCacheDir := filepath.Join(cacheRoot, "packs", rp.FrameID, rp.Pack.ID)
		if rp.Pack.Station != "" && rp.Pack.Station != "none" {
			stationsUsed[rp.Pack.Station] = true
		}

		packRep, err := executeMotionBuildPack(motionBuildPackOpts{
			PackPath:     rp.PackPath,
			OutDir:       packCacheDir,
			ReferenceRig: frameRefAbs[rp.FrameID],
			RigOverride:  rigProfile,
			Only:         strings.Join(rp.Ref.Only, ","),
			Force:        opts.Force,
			HostOverride: opts.HostOverride,
			ColabHost:    opts.ColabHost,
			ColabSession: opts.ColabSession,
			WantCritique: opts.WantCritique,
			LibraryPath:  opts.LibraryPath,
			Quiet:        true,
			Worker:       worker,
		})
		if err != nil {
			report.OK = false
			report.Errors = append(report.Errors, fmt.Sprintf("%s/%s: %v", rp.FrameID, rp.Pack.ID, err))
			report.Packs = append(report.Packs, bankPackBuildSummary{
				FrameID:    rp.FrameID,
				PackID:     rp.Pack.ID,
				PackPath:   rp.PackPath,
				OutGlb:     rp.OutRel,
				Status:     "FAIL",
				OK:         false,
				ElapsedSec: round2(time.Since(packStart).Seconds()),
				Errors:     []string{err.Error()},
			})
			continue
		}

		// Copy merged GLB + marks sidecar to clean bank output tree
		outGlbAbs := filepath.Join(outAbs, filepath.FromSlash(rp.OutRel))
		outMarksAbs := filepath.Join(outAbs, filepath.FromSlash(rp.MarksRel))
		if packRep.MergedGlb != "" {
			if err := os.MkdirAll(filepath.Dir(outGlbAbs), 0o755); err != nil {
				return nil, err
			}
			if err := copyFile(packRep.MergedGlb, outGlbAbs); err != nil {
				return nil, fmt.Errorf("copy merged pack GLB %s: %w", rp.OutRel, err)
			}
		}
		hasMarks := false
		if packRep.MergedMarks != "" {
			if _, err := os.Stat(packRep.MergedMarks); err == nil {
				if err := copyFile(packRep.MergedMarks, outMarksAbs); err == nil {
					hasMarks = true
				}
			}
		}

		// Inspect merged GLB for exact durations, morph targets, and engine-compatible rigSignature
		var glbMeta *glbInspectResult
		if packRep.MergedGlb != "" {
			glbMeta, _ = inspectGlbMetadata(outGlbAbs)
		}

		// Parse merged marks JSON (footContacts, interruptWindows, hubIn/hubOut, rootMotion)
		marksByClip := parseMarksSidecar(outMarksAbs)

		// Index pack clip specs by clip name for loop/seed lookup
		clipSpecByName := map[string]motionPackClipSpec{}
		for _, cs := range rp.Pack.Clips {
			clipSpecByName[cs.Name] = cs
		}

		frameEntry := runtimeFrames[rp.FrameID]
		if glbMeta != nil && glbMeta.RigSignature != "" {
			if frameEntry.RigSignature == "" {
				frameEntry.RigSignature = glbMeta.RigSignature
				frameRigSig[rp.FrameID] = glbMeta.RigSignature
				frameRefJointCount[rp.FrameID] = glbMeta.JointCount
			} else if frameRefJointCount[rp.FrameID] == glbMeta.JointCount && frameEntry.RigSignature != glbMeta.RigSignature {
				errMsg := fmt.Sprintf("%s/%s: clip-pack rigSignature (%s) disagrees with frame %q body (%s) at 1e-6 bind/rest precision",
					rp.FrameID, rp.Pack.ID, glbMeta.RigSignature, rp.FrameID, frameEntry.RigSignature)
				report.OK = false
				report.Errors = append(report.Errors, errMsg)
			}
		}
		cachedCount := 0
		hasWarn := false
		var packClipNames []string

		for _, cr := range packRep.Clips {
			if cr.Cached {
				cachedCount++
			}
			if cr.WarnCount > 0 {
				hasWarn = true
			}
			packClipNames = append(packClipNames, cr.Name)

			cs := clipSpecByName[cr.Name]
			isLoop := cs.Finish != nil && cs.Finish.Loop != nil && *cs.Finish.Loop
			var seed motionSeedEntry
			if cs.Source.Kind == "seed" {
				seed = seedByID[cs.Source.SeedID]
				if cs.Finish == nil || cs.Finish.Loop == nil {
					isLoop = seed.Loop
				}
			}

			durationSec := 0.0
			if glbMeta != nil {
				if d, ok := glbMeta.ClipDurations[cr.Name]; ok && d > 0 {
					durationSec = d
				}
			}
			mc := marksByClip[cr.Name]
			if durationSec == 0 && mc.Duration > 0 {
				durationSec = roundTo(mc.Duration, 1e4)
			}
			if durationSec == 0 && seed.DurationSec > 0 {
				durationSec = seed.DurationSec
			}

			strideM := 0.0
			isInPlace := cs.Finish != nil && strings.EqualFold(strings.TrimSpace(cs.Finish.LoopTravel), "in_place")
			if mc.RootMotion != nil && mc.RootMotion.HorizontalDistanceM > 0.05 {
				strideM = roundTo(mc.RootMotion.HorizontalDistanceM, 1e3)
			} else if !isInPlace && mc.RootMotion == nil && seed.StrideM > 0 {
				strideM = seed.StrideM
			}

			hubIn := mc.HubIn
			if hubIn == "" && cs.Finish != nil {
				hubIn = cs.Finish.HubIn
			}
			if hubIn == "" {
				hubIn = seed.HubIn
			}
			hubOut := mc.HubOut
			if hubOut == "" && cs.Finish != nil {
				hubOut = cs.Finish.HubOut
			}
			if hubOut == "" {
				hubOut = seed.HubOut
			}
			stationID := mc.StationID
			if stationID == "" && cs.Station != nil && *cs.Station != "none" {
				stationID = *cs.Station
			}
			if stationID == "" && (cs.Station == nil || *cs.Station != "none") {
				stationID = rp.Pack.Station
			}
			if stationID != "" && stationID != "none" {
				stationsUsed[stationID] = true
			}

			auditStatus := "pass"
			if !cr.OK {
				auditStatus = "fail"
			} else if cr.WarnCount > 0 {
				auditStatus = "warn"
			}

			entry := runtimeClipEntry{
				PackID:           rp.Pack.ID,
				Glb:              filepath.ToSlash(rp.OutRel),
				DurationSec:      durationSec,
				Loop:             isLoop,
				StrideM:          strideM,
				FootContacts:     mc.FootContacts,
				InterruptWindows: mc.InterruptWindows,
				HubIn:            hubIn,
				HubOut:           hubOut,
				StationID:        stationID,
				AuditStatus:      auditStatus,
			}
			if glbMeta != nil && len(glbMeta.MorphTargets) > 0 {
				entry.MorphTargets = glbMeta.MorphTargets
			}
			frameEntry.Clips[cr.Name] = entry
		}

		// Extract fitted prop sockets from each prop's weapon-rig/1 JSON
		for _, pr := range packRep.Props {
			ps := rp.Pack.Props[pr.Key]
			propOutRel := filepath.ToSlash(filepath.Join("props", fmt.Sprintf("%s-%s.weapon-rig.json", rp.FrameID, pr.Key)))
			propOutAbs := filepath.Join(outAbs, filepath.FromSlash(propOutRel))
			if pr.WeaponRigPath != "" {
				_ = os.MkdirAll(filepath.Dir(propOutAbs), 0o755)
				_ = copyFile(pr.WeaponRigPath, propOutAbs)
			}
			propEntry := extractPropSocketEntry(pr, ps, propOutRel)
			frameEntry.Props[pr.Key] = propEntry
			addProv(runtimeProvenanceEntry{
				Asset:       "prop:" + pr.Key,
				Kind:        "prop",
				Source:      nonEmptyOrDash(ps.Glb + ps.Preset),
				License:     "MIT",
				Attribution: "Asset Studio Motion Foundry prop socket (weapon-rig/1)",
			})
		}

		licSummary := strings.Join(rp.Licenses, " + ")
		if licSummary == "" {
			licSummary = "MIT"
		}
		packEntry := runtimeFramePackEntry{
			PackID:  rp.Pack.ID,
			Glb:     filepath.ToSlash(rp.OutRel),
			License: licSummary,
			Clips:   packClipNames,
		}
		if hasMarks {
			packEntry.Marks = filepath.ToSlash(rp.MarksRel)
		}
		frameEntry.ClipPacks = append(frameEntry.ClipPacks, packEntry)
		runtimeFrames[rp.FrameID] = frameEntry

		status := "PASS"
		if !packRep.OK {
			status = "FAIL"
			report.OK = false
			for _, e := range packRep.Errors {
				report.Errors = append(report.Errors, fmt.Sprintf("%s/%s: %s", rp.FrameID, rp.Pack.ID, e))
			}
		} else if cachedCount == len(packRep.Clips) && len(packRep.Clips) > 0 {
			status = "CACHED"
		} else if hasWarn {
			status = "WARN"
		}
		report.Packs = append(report.Packs, bankPackBuildSummary{
			FrameID:    rp.FrameID,
			PackID:     rp.Pack.ID,
			PackPath:   rp.PackPath,
			OutGlb:     filepath.ToSlash(rp.OutRel),
			Status:     status,
			OK:         packRep.OK,
			ClipCount:  len(packRep.Clips),
			Cached:     cachedCount,
			ElapsedSec: round2(time.Since(packStart).Seconds()),
			Errors:     packRep.Errors,
		})
	}

	// Verify every activity clip binding exists in at least one frame (warn if absent on a frame)
	if len(onlySet) == 0 {
		actIDs := sortedKeysMap(bank.Activities)
		for _, aid := range actIDs {
			act := bank.Activities[aid]
			clips := activityClipNames(act)
			for _, cname := range clips {
				for _, fid := range frameIDs {
					if _, ok := runtimeFrames[fid].Clips[cname]; !ok {
						report.Warnings = append(report.Warnings,
							fmt.Sprintf("activity %q references clip %q which was not produced on frame %q", aid, cname, fid))
					}
				}
			}
		}
	}

	// Resolve station entries referenced by packs/activities
	runtimeStations := map[string]runtimeStationEntry{}
	var stKeys []string
	for stID := range stationsUsed {
		stKeys = append(stKeys, stID)
	}
	sort.Strings(stKeys)
	for _, stID := range stKeys {
		if entry, ok := stationEntryByID[stID]; ok {
			rs := runtimeStationEntry{
				ID:                 entry.ID,
				Label:              entry.Label,
				WorkSurfaceHeightM: entry.WorkSurfaceHeightM,
				HubIn:              entry.HubIn,
				HubOut:             entry.HubOut,
				Props:              entry.Props,
			}
			if entry.ID == "chair_table" {
				rs.SeatHeightM = entry.WorkSurfaceHeightM
			}
			if entry.Path != "" {
				stAbs := resolvePathRelOrRepo(entry.Path, filepath.Dir(opts.LibraryPath), repoRoot)
				if raw, err := os.ReadFile(stAbs); err == nil {
					var stDoc struct {
						StandOrigin []float64 `json:"standOrigin"`
					}
					if json.Unmarshal(raw, &stDoc) == nil && len(stDoc.StandOrigin) == 3 {
						rs.StandOrigin = stDoc.StandOrigin
					}
				}
			}
			runtimeStations[stID] = rs
		} else {
			runtimeStations[stID] = runtimeStationEntry{ID: stID}
		}
	}

	// Sort provenance deterministically
	sort.Slice(provenance, func(i, j int) bool {
		if provenance[i].Kind != provenance[j].Kind {
			return provenance[i].Kind < provenance[j].Kind
		}
		return provenance[i].Asset < provenance[j].Asset
	})

	castOut := bank.Cast
	if castOut == nil {
		castOut = map[string]string{}
	}
	interactionsOut := bank.Interactions
	if interactionsOut == nil {
		interactionsOut = map[string]map[string]any{}
	}

	manifest := motionBankRuntimeManifest{
		Schema:       "motion-bank-runtime/1",
		BankID:       bank.ID,
		Version:      bank.Version,
		BuiltAt:      time.Now().UTC().Format(time.RFC3339),
		Rig:          rigProfile,
		FPS:          fps,
		Frames:       runtimeFrames,
		Bodies:       runtimeBodies,
		Cast:         castOut,
		Stations:     runtimeStations,
		Activities:   bank.Activities,
		Interactions: interactionsOut,
		Provenance:   provenance,
	}

	// Write bank.runtime.json, LICENSES.md, and bank-report.json
	manifestPath := filepath.Join(outAbs, "bank.runtime.json")
	if mb, err := json.MarshalIndent(manifest, "", "  "); err != nil {
		return nil, err
	} else if err := os.WriteFile(manifestPath, append(mb, '\n'), 0o644); err != nil {
		return nil, err
	}
	report.RuntimeManifest = manifestPath

	licensesPath := filepath.Join(outAbs, "LICENSES.md")
	if err := os.WriteFile(licensesPath, []byte(renderBankLicensesMarkdown(&manifest)), 0o644); err != nil {
		return nil, err
	}
	report.LicensesFile = licensesPath

	report.ElapsedSec = round2(time.Since(startTime).Seconds())
	reportTarget := strings.TrimSpace(opts.ReportPath)
	if !strings.EqualFold(reportTarget, "none") {
		reportPath := filepath.Join(outAbs, "bank-report.json")
		if reportTarget != "" {
			if absRep, err := filepath.Abs(reportTarget); err == nil {
				reportPath = absRep
			}
		}
		_ = os.MkdirAll(filepath.Dir(reportPath), 0o755)
		if rb, err := json.MarshalIndent(report, "", "  "); err == nil {
			_ = os.WriteFile(reportPath, append(rb, '\n'), 0o644)
		}
	}
	return report, nil
}

// ── Internal Bank Helpers ────────────────────────────────────────────────────────────────────

func sortedKeysMap[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

func activityClipNames(a motionBankActivitySpec) []string {
	var out []string
	for _, c := range []string{a.Clip, a.InClip, a.LoopClip, a.AckClip, a.OutClip} {
		if strings.TrimSpace(c) != "" {
			out = append(out, strings.TrimSpace(c))
		}
	}
	return out
}

func resolveClipLicense(c motionPackClipSpec, seedByID map[string]motionSeedEntry, packDir, repoRoot string) (license, attribution, source string) {
	switch c.Source.Kind {
	case "seed":
		if seed, ok := seedByID[c.Source.SeedID]; ok {
			src := seed.Source.Path
			if src == "" {
				src = seed.Source.VideoURL
			}
			return seed.Source.License, seed.Source.Attribution, src
		}
		return "", "", "seed:" + c.Source.SeedID
	case "spec":
		return "MIT", "Asset Studio Motion Foundry (authored procedural spec)", c.Source.Path
	case "kimodo":
		return "NVIDIA-Open-Model-License", "Generated with nvidia/Kimodo-SOMA-RP-v1.2 (NVIDIA Open Model License)", c.Source.Choreo
	case "glb":
		// Check if matching a known seed path or carrying an inline license in JSON
		p := resolvePathRelOrRepo(c.Source.Path, packDir, repoRoot)
		for _, seed := range seedByID {
			if seed.Source.Path != "" && resolvePathRelOrRepo(seed.Source.Path, repoRoot, repoRoot) == p {
				return seed.Source.License, seed.Source.Attribution, seed.Source.Path
			}
		}
		if strings.HasSuffix(strings.ToLower(p), ".json") {
			if raw, err := os.ReadFile(p); err == nil {
				var doc struct {
					License     string `json:"license"`
					Attribution string `json:"attribution"`
					About       string `json:"about"`
				}
				if json.Unmarshal(raw, &doc) == nil {
					if doc.License != "" {
						return doc.License, doc.Attribution, c.Source.Path
					}
					if strings.Contains(doc.About, "Kimodo-SOMA-RP") {
						return "NVIDIA-Open-Model-License", doc.About, c.Source.Path
					}
				}
			}
		}
		return "", "", c.Source.Path
	case "capture":
		src := c.Source.VideoURL
		if src == "" {
			src = c.Source.Video
		}
		for _, seed := range seedByID {
			if seed.Source.VideoURL != "" && seed.Source.VideoURL == c.Source.VideoURL {
				return seed.Source.License, seed.Source.Attribution, src
			}
		}
		return "", "", src
	default:
		return "", "", c.Source.Path
	}
}

func resolveBankBodyJobs(requestedJobs, bodyCount, numCPU int) int {
	if bodyCount <= 1 {
		return 1
	}
	if numCPU < 1 {
		numCPU = 1
	}
	n := requestedJobs
	if n <= 0 {
		n = 4
		if numCPU < n {
			n = numCPU
		}
	}
	if n > bodyCount {
		n = bodyCount
	}
	if n < 1 {
		return 1
	}
	return n
}

func computeBankBodyCacheKey(bodyID, rigProfile string, rawRecipe []byte, lod *motionBankLodConfig) string {
	h := sha256.New()
	h.Write([]byte("bank-body/1:" + bodyID + ":" + rigProfile + ":"))
	h.Write(rawRecipe)
	lodBytes, _ := json.Marshal(lod)
	h.Write(lodBytes)
	return hex.EncodeToString(h.Sum(nil))
}

func isBankBodyLodCached(
	bodyID, recipeAbs, nearAbs, farAbs, cacheRoot, rigProfile string,
	lod *motionBankLodConfig,
	force bool,
) (bool, error) {
	if force {
		return false, nil
	}
	rawRecipe, err := os.ReadFile(recipeAbs)
	if err != nil {
		return false, fmt.Errorf("read recipe %s: %w", recipeAbs, err)
	}
	cacheKey := computeBankBodyCacheKey(bodyID, rigProfile, rawRecipe, lod)
	shaPath := filepath.Join(cacheRoot, "bodies", bodyID+".sha256")
	nearReady := checkCacheFile(nearAbs, shaPath, cacheKey)
	farReady := farAbs == "" || checkCacheFile(farAbs, shaPath, cacheKey)
	return nearReady && farReady, nil
}

func exportBankBodyLod(
	worker *nodeworker.Client,
	bodyID, recipeAbs, nearAbs, farAbs, cacheRoot, rigProfile string,
	lod *motionBankLodConfig,
	force bool,
) (bool, error) {
	rawRecipe, err := os.ReadFile(recipeAbs)
	if err != nil {
		return false, fmt.Errorf("read recipe %s: %w", recipeAbs, err)
	}
	var recipeDoc map[string]any
	if err := json.Unmarshal(rawRecipe, &recipeDoc); err != nil {
		return false, fmt.Errorf("parse recipe %s: %w", recipeAbs, err)
	}

	cacheKey := computeBankBodyCacheKey(bodyID, rigProfile, rawRecipe, lod)

	bodyCacheDir := filepath.Join(cacheRoot, "bodies")
	_ = os.MkdirAll(bodyCacheDir, 0o755)
	shaPath := filepath.Join(bodyCacheDir, bodyID+".sha256")
	nearReady := checkCacheFile(nearAbs, shaPath, cacheKey)
	farReady := farAbs == "" || checkCacheFile(farAbs, shaPath, cacheKey)
	if !force && nearReady && farReady {
		return true, nil
	}

	fullAbs := filepath.Join(bodyCacheDir, bodyID+".full.glb")
	exportParams := map[string]any{}
	for k, v := range recipeDoc {
		exportParams[k] = v
	}
	exportParams["out"] = fullAbs
	if _, hasOnlyVisible := exportParams["onlyVisible"]; !hasOnlyVisible {
		exportParams["onlyVisible"] = true
	}
	if rigProfile == "ue5-core-82" || rigProfile == "ue5-fps-72" {
		exportParams["rig"] = rigProfile
	}
	if _, hasDir := exportParams["assetDir"]; !hasDir {
		exportParams["assetDir"] = filepath.Dir(recipeAbs)
	}
	ctxE, cancelE := context.WithTimeout(context.Background(), 180*time.Second)
	var expOut map[string]any
	err = worker.Call(ctxE, "parahuman.export_glb", exportParams, &expOut)
	cancelE()
	if err != nil {
		return false, fmt.Errorf("parahuman.export_glb: %w", err)
	}

	// Near LOD light copy
	nearTris := 24000
	nearPic := 2048
	nearCleanFace := true
	keepAuto := true
	var keepList []string
	if lod != nil && lod.Near != nil {
		if lod.Near.Triangles > 0 {
			nearTris = lod.Near.Triangles
		}
		if lod.Near.Picture > 0 {
			nearPic = lod.Near.Picture
		}
		if lod.Near.CleanFace != nil {
			nearCleanFace = *lod.Near.CleanFace
		}
		if lod.Near.KeepCoveredAuto != nil {
			keepAuto = *lod.Near.KeepCoveredAuto
		}
		keepList = append(keepList, lod.Near.KeepCovered...)
	}
	if keepAuto {
		if paramsMap, ok := recipeDoc["params"].(map[string]any); ok {
			for _, k := range []string{"outfit.top", "outfit.bottom"} {
				if v, ok := paramsMap[k].(string); ok && v != "" && v != "none" {
					if !strings.HasPrefix(v, "garment.") {
						v = "garment." + v
					}
					keepList = append(keepList, v)
				}
			}
		}
	}
	_ = os.MkdirAll(filepath.Dir(nearAbs), 0o755)
	nearParams := map[string]any{
		"in":        fullAbs,
		"out":       nearAbs,
		"triangles": nearTris,
		"picture":   nearPic,
		"cleanFace": nearCleanFace,
	}
	if len(keepList) > 0 {
		nearParams["keepCovered"] = keepList
	}
	ctxN, cancelN := context.WithTimeout(context.Background(), 180*time.Second)
	var nearOut map[string]any
	err = worker.Call(ctxN, "parahuman.light_copy", nearParams, &nearOut)
	cancelN()
	if err != nil {
		return false, fmt.Errorf("parahuman.light_copy (near): %w", err)
	}

	// Optional Far LOD light copy (plainFar strips morph targets & clips)
	if farAbs != "" {
		farTris := 5500
		farPic := 512
		farCleanFace := false
		farPlain := true
		if lod != nil && lod.Far != nil {
			if lod.Far.Triangles > 0 {
				farTris = lod.Far.Triangles
			}
			if lod.Far.Picture > 0 {
				farPic = lod.Far.Picture
			}
			if lod.Far.CleanFace != nil {
				farCleanFace = *lod.Far.CleanFace
			}
			if lod.Far.PlainFar != nil {
				farPlain = *lod.Far.PlainFar
			}
		}
		farParams := map[string]any{
			"in":        fullAbs,
			"out":       farAbs,
			"triangles": farTris,
			"picture":   farPic,
			"cleanFace": farCleanFace,
			"plainFar":  farPlain,
		}
		ctxF, cancelF := context.WithTimeout(context.Background(), 180*time.Second)
		var farOut map[string]any
		err = worker.Call(ctxF, "parahuman.light_copy", farParams, &farOut)
		cancelF()
		if err != nil {
			return false, fmt.Errorf("parahuman.light_copy (far): %w", err)
		}
	}

	_ = os.WriteFile(shaPath, []byte(cacheKey+"\n"), 0o644)
	return false, nil
}

type parsedMarksClip struct {
	Name             string                   `json:"name"`
	Duration         float64                  `json:"duration"`
	HubIn            string                   `json:"hubIn"`
	HubOut           string                   `json:"hubOut"`
	StationID        string                   `json:"stationId"`
	FootContacts     *runtimeFootContacts     `json:"footContacts"`
	InterruptWindows []runtimeInterruptWindow `json:"interruptWindows"`
	RootMotion       *struct {
		HorizontalDistanceM float64 `json:"horizontalDistanceM"`
		AvgSpeedMps         float64 `json:"avgSpeedMps"`
	} `json:"rootMotion"`
}

func parseMarksSidecar(marksPath string) map[string]parsedMarksClip {
	out := map[string]parsedMarksClip{}
	raw, err := os.ReadFile(marksPath)
	if err != nil {
		return out
	}
	var doc struct {
		Clips []parsedMarksClip `json:"clips"`
	}
	if json.Unmarshal(raw, &doc) != nil {
		return out
	}
	for _, c := range doc.Clips {
		if c.Name != "" {
			out[c.Name] = c
		}
	}
	return out
}

func extractPropSocketEntry(pr packPropReport, ps motionPackPropSpec, relPath string) runtimePropSocketEntry {
	entry := runtimePropSocketEntry{
		Hand:          pr.Hand,
		AttachBone:    defaultHandBone(pr.Hand),
		Preset:        ps.Preset,
		PropGlb:       ps.Glb,
		Role:          ps.Role,
		FitScore:      pr.FitScore,
		WeaponRigPath: relPath,
		Socket: runtimePropSocket{
			Rotation: [4]float64{0, 0, 0, 1},
			Scale:    1,
		},
	}
	raw, err := os.ReadFile(pr.WeaponRigPath)
	if err != nil {
		return entry
	}
	var wr struct {
		Side     string `json:"side"`
		HandBone string `json:"handBone"`
		Socket   struct {
			Position   []float64 `json:"position"`
			Quaternion []float64 `json:"quaternion"`
			Scale      any       `json:"scale"`
		} `json:"socket"`
		FingerQuaternions map[string][4]float64 `json:"fingerQuaternions"`
		Fit               *struct {
			Score float64 `json:"score"`
		} `json:"fit"`
	}
	if json.Unmarshal(raw, &wr) != nil {
		return entry
	}
	if wr.HandBone != "" {
		entry.AttachBone = wr.HandBone
	}
	if len(wr.Socket.Position) == 3 {
		copy(entry.Socket.Position[:], wr.Socket.Position)
	}
	if len(wr.Socket.Quaternion) == 4 {
		copy(entry.Socket.Rotation[:], wr.Socket.Quaternion)
	}
	switch sc := wr.Socket.Scale.(type) {
	case float64:
		if sc > 0 {
			entry.Socket.Scale = sc
		}
	case []any:
		if len(sc) > 0 {
			if f, ok := sc[0].(float64); ok && f > 0 {
				entry.Socket.Scale = f
			}
		}
	}
	if len(wr.FingerQuaternions) > 0 {
		entry.FingerQuaternions = wr.FingerQuaternions
	}
	if wr.Fit != nil && wr.Fit.Score > 0 && entry.FitScore == 0 {
		entry.FitScore = wr.Fit.Score
	}
	return entry
}

func defaultHandBone(hand string) string {
	if strings.EqualFold(hand, "L") {
		return "hand_l"
	}
	return "hand_r"
}

func renderBankLicensesMarkdown(m *motionBankRuntimeManifest) string {
	var b strings.Builder
	fmt.Fprintf(&b, "# Provenance & Attribution — %s (%s)\n\n", m.BankID, m.Version)
	fmt.Fprintf(&b, "- **Built:** `%s`\n", m.BuiltAt)
	fmt.Fprintf(&b, "- **Rig:** `%s` @ `%.0f fps`\n\n", m.Rig, m.FPS)
	b.WriteString("| Kind | Asset | License | Attribution / Source |\n")
	b.WriteString("| --- | --- | --- | --- |\n")
	for _, p := range m.Provenance {
		note := p.Attribution
		if note == "" {
			note = p.Source
		}
		note = strings.ReplaceAll(note, "|", "\\|")
		fmt.Fprintf(&b, "| %s | `%s` | `%s` | %s |\n", p.Kind, p.Asset, nonEmptyOrDash(p.License), note)
	}
	return b.String()
}

func printBankBuildReport(r *bankBuildReport) {
	hdr := "OK"
	if r.DryRun {
		hdr = "DRY-RUN"
	} else if !r.OK {
		hdr = "FAIL"
	}
	fmt.Printf("%s  motion build-bank %q (rig=%s, %.0f fps, %.2fs) -> %s\n",
		hdr, r.BankID, r.Rig, r.FPS, r.ElapsedSec, r.OutDir)
	if len(r.Bodies) > 0 {
		fmt.Println("  Bodies:")
		for _, b := range r.Bodies {
			sig := b.RigSignature
			if sig == "" {
				sig = "-"
			}
			fmt.Printf("    [%-8s] %-16s frame=%-14s near=%-24s sig=%s\n",
				b.Status, b.BodyID, b.FrameID, b.NearGlb, sig)
		}
	}
	fmt.Println("  Packs:")
	for _, p := range r.Packs {
		fmt.Printf("    [%-7s] %-14s / %-20s clips=%2d (cached=%2d) %.2fs -> %s\n",
			p.Status, p.FrameID, p.PackID, p.ClipCount, p.Cached, p.ElapsedSec, p.OutGlb)
		for _, e := range p.Errors {
			fmt.Printf("             ERROR: %s\n", e)
		}
	}
	if len(r.Warnings) > 0 {
		fmt.Println("  Warnings:")
		for _, w := range r.Warnings {
			fmt.Printf("    WARN: %s\n", w)
		}
	}
	if r.RuntimeManifest != "" {
		fmt.Printf("  Runtime Manifest: %s\n", r.RuntimeManifest)
	}
	if r.LicensesFile != "" {
		fmt.Printf("  Licenses Ledger:  %s\n", r.LicensesFile)
	}
}
