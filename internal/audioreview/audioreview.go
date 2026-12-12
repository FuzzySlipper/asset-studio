package audioreview

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

const (
	// SharedPeakCeilingDBTP ensures matched takes never clip the DAC (including MP3 peak overshoot).
	SharedPeakCeilingDBTP = -1.0
	// MaxLoudnessBoostDB caps loudness boost so silent/sparse stems aren't amplified into noise.
	MaxLoudnessBoostDB = 12.0
	// UnequalTailWarnSec triggers a warning when takes start/end diverge by more than this many seconds.
	UnequalTailWarnSec = 0.25
)

// FlexSeconds parses either a JSON number (seconds) or a time string ("1:24.5", "84.5").
type FlexSeconds float64

func (f *FlexSeconds) UnmarshalJSON(data []byte) error {
	trimmed := strings.TrimSpace(string(data))
	if trimmed == "" || trimmed == "null" {
		return nil
	}
	if strings.HasPrefix(trimmed, "\"") {
		var s string
		if err := json.Unmarshal(data, &s); err != nil {
			return err
		}
		v, err := ParseTime(s)
		if err != nil {
			return err
		}
		*f = FlexSeconds(v)
		return nil
	}
	var num float64
	if err := json.Unmarshal(data, &num); err != nil {
		return fmt.Errorf("invalid time value %s: %w", trimmed, err)
	}
	if math.IsNaN(num) || math.IsInf(num, 0) {
		return fmt.Errorf("non-finite time value %s", trimmed)
	}
	*f = FlexSeconds(num)
	return nil
}

// LoopSpec represents a start..end loop window in song-clock seconds.
type LoopSpec struct {
	Start float64 `json:"start"`
	End   float64 `json:"end"`
}

func (l *LoopSpec) UnmarshalJSON(data []byte) error {
	trimmed := strings.TrimSpace(string(data))
	if trimmed == "" || trimmed == "null" {
		return nil
	}
	// String form: "1:44..1:56"
	if strings.HasPrefix(trimmed, "\"") {
		var s string
		if err := json.Unmarshal(data, &s); err != nil {
			return err
		}
		parsed, err := ParseLoop(s)
		if err != nil {
			return err
		}
		*l = parsed
		return nil
	}
	// Array form: [104, 116] or ["1:44", "1:56"]
	if strings.HasPrefix(trimmed, "[") {
		var pair []FlexSeconds
		if err := json.Unmarshal(data, &pair); err != nil {
			return err
		}
		if len(pair) != 2 {
			return fmt.Errorf("loop array must have 2 elements [start, end]")
		}
		l.Start = float64(pair[0])
		l.End = float64(pair[1])
		return nil
	}
	// Object form: {"start": 104, "end": 116}
	var obj struct {
		Start *FlexSeconds `json:"start"`
		End   *FlexSeconds `json:"end"`
	}
	if err := json.Unmarshal(data, &obj); err != nil {
		return err
	}
	if obj.Start == nil || obj.End == nil {
		return fmt.Errorf("loop object requires start and end")
	}
	l.Start = float64(*obj.Start)
	l.End = float64(*obj.End)
	return nil
}

// MarkSpec is a named jump marker in song-clock seconds.
type MarkSpec struct {
	At    FlexSeconds `json:"at"`
	Label string      `json:"label"`
}

// TakeSpec is an input audio take inside a comparison group.
type TakeSpec struct {
	ID     string       `json:"id"`
	Label  string       `json:"label,omitempty"`
	File   string       `json:"file"`
	Origin *FlexSeconds `json:"origin,omitempty"`
	Note   string       `json:"note,omitempty"`
}

// GroupSpec is an input comparison group in a listening room request.
type GroupSpec struct {
	ID       string       `json:"id"`
	Title    string       `json:"title,omitempty"`
	Question string       `json:"question,omitempty"`
	Levels   string       `json:"levels,omitempty"` // preserve (default) | match
	Origin   *FlexSeconds `json:"origin,omitempty"`
	Loop     *LoopSpec    `json:"loop,omitempty"`
	Marks    []MarkSpec   `json:"marks,omitempty"`
	Takes    []TakeSpec   `json:"takes"`
}

// RequestSpec is the top-level JSON request for `studio review audio --request`.
type RequestSpec struct {
	Title       string      `json:"title"`
	Project     string      `json:"project,omitempty"`
	Description string      `json:"description,omitempty"`
	Groups      []GroupSpec `json:"groups"`
}

// RangeSpan is a resolved [start, end] interval in song-clock seconds.
type RangeSpan struct {
	Start float64 `json:"start"`
	End   float64 `json:"end"`
}

// ResolvedMark is a stored marker in metadata.audioReview.
type ResolvedMark struct {
	At    float64 `json:"at"`
	Label string  `json:"label"`
}

// ResolvedTake is one ingested take inside metadata.audioReview.
type ResolvedTake struct {
	ID           string   `json:"id"`
	Label        string   `json:"label"`
	File         string   `json:"file"`
	OriginalFile string   `json:"originalFile,omitempty"`
	Origin       float64  `json:"origin"`
	Duration     float64  `json:"duration"`
	Gain         float64  `json:"gain"`
	GainDB       float64  `json:"gainDb"`
	LUFS         *float64 `json:"lufs,omitempty"`
	TruePeakDB   *float64 `json:"truePeakDb,omitempty"`
	Transcoded   bool     `json:"transcoded,omitempty"`
	Note         string   `json:"note,omitempty"`
	SampleRate   int      `json:"sampleRate,omitempty"`
	Channels     int      `json:"channels,omitempty"`
	Codec        string   `json:"codec,omitempty"`
}

// ResolvedGroup is one comparison group inside metadata.audioReview.
type ResolvedGroup struct {
	ID            string         `json:"id"`
	Title         string         `json:"title"`
	Question      string         `json:"question,omitempty"`
	Levels        string         `json:"levels"`
	Origin        float64        `json:"origin"`
	Loop          *RangeSpan     `json:"loop,omitempty"`
	CommonRange   *RangeSpan     `json:"commonRange,omitempty"`
	PlayableRange RangeSpan      `json:"playableRange"`
	Marks         []ResolvedMark `json:"marks,omitempty"`
	Takes         []ResolvedTake `json:"takes"`
	Warnings      []string       `json:"warnings,omitempty"`
}

// AudioReviewMetadata is persisted inside ReviewBatch.Metadata["audioReview"].
type AudioReviewMetadata struct {
	Version int             `json:"version"`
	Groups  []ResolvedGroup `json:"groups"`
}

// PlannedUpload maps one local or transcoded file to its deterministic Hub media name.
type PlannedUpload struct {
	StoredName   string
	UploadPath   string
	OriginalPath string
	Transcoded   bool
}

// Plan is the resolved pre-upload result of analyzing and (optionally) transcoding a RequestSpec.
type Plan struct {
	Title       string
	Project     string
	Description string
	Metadata    AudioReviewMetadata
	Uploads     []PlannedUpload
	Warnings    []string
	tempDir     string
}

// Cleanup deletes any temporary transcoded MP3 files created during planning.
func (p *Plan) Cleanup() {
	if p != nil && p.tempDir != "" {
		_ = os.RemoveAll(p.tempDir)
		p.tempDir = ""
	}
}

// ProbeInfo holds probed media properties from ffprobe.
type ProbeInfo struct {
	Duration   float64
	SampleRate int
	Channels   int
	Codec      string
}

// LoudnessInfo holds EBU R128 integrated loudness and true peak measurements.
type LoudnessInfo struct {
	LUFS       float64
	TruePeakDB float64
	Valid      bool
}

// ResolveOptions configures how ResolvePlan probes, transcodes, and resolves relative paths.
type ResolveOptions struct {
	BaseDir     string
	NoTranscode bool
	FFmpegBin   string
	FFprobeBin  string
	// ProbeFn and LoudnessFn and TranscodeFn can be overridden in unit tests.
	ProbeFn     func(path string) (ProbeInfo, error)
	LoudnessFn  func(path string, startSec, durationSec float64) (LoudnessInfo, error)
	TranscodeFn func(srcPath, dstPath string) error
	ProgressW   func(format string, args ...any)
}

// ParseTime parses decimal seconds ("84.5") or mm:ss(.s) ("1:24.5") or hh:mm:ss(.s).
func ParseTime(raw string) (float64, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return 0, fmt.Errorf("empty time string")
	}
	if !strings.Contains(s, ":") {
		v, err := strconv.ParseFloat(s, 64)
		if err != nil || math.IsNaN(v) || math.IsInf(v, 0) || v < 0 {
			return 0, fmt.Errorf("invalid time %q", raw)
		}
		return v, nil
	}
	parts := strings.Split(s, ":")
	if len(parts) < 2 || len(parts) > 3 {
		return 0, fmt.Errorf("invalid time %q (expected seconds or m:ss.s)", raw)
	}
	var total float64
	for i, part := range parts {
		part = strings.TrimSpace(part)
		if part == "" {
			return 0, fmt.Errorf("invalid time %q", raw)
		}
		v, err := strconv.ParseFloat(part, 64)
		if err != nil || math.IsNaN(v) || math.IsInf(v, 0) || v < 0 {
			return 0, fmt.Errorf("invalid time %q", raw)
		}
		if i > 0 && v >= 60 {
			return 0, fmt.Errorf("invalid time %q (segment >= 60)", raw)
		}
		total = total*60 + v
	}
	return total, nil
}

// ParseLoop parses "start..end" (e.g. "1:44..1:56" or "78..94").
func ParseLoop(raw string) (LoopSpec, error) {
	s := strings.TrimSpace(raw)
	idx := strings.Index(s, "..")
	if idx < 0 {
		return LoopSpec{}, fmt.Errorf("invalid loop %q (expected start..end)", raw)
	}
	start, err := ParseTime(s[:idx])
	if err != nil {
		return LoopSpec{}, fmt.Errorf("invalid loop start in %q: %w", raw, err)
	}
	end, err := ParseTime(s[idx+2:])
	if err != nil {
		return LoopSpec{}, fmt.Errorf("invalid loop end in %q: %w", raw, err)
	}
	if end <= start {
		return LoopSpec{}, fmt.Errorf("loop end (%.3f) must be greater than start (%.3f)", end, start)
	}
	return LoopSpec{Start: start, End: end}, nil
}

// SplitFirstKV splits "key=value" on the first '=' only.
func SplitFirstKV(raw string) (key, val string, ok bool) {
	idx := strings.IndexByte(raw, '=')
	if idx < 0 {
		return "", raw, false
	}
	return strings.TrimSpace(raw[:idx]), strings.TrimSpace(raw[idx+1:]), true
}

// FormatTime formats seconds as m:ss.s (or m:ss if integer).
func FormatTime(sec float64) string {
	if sec < 0 {
		sec = 0
	}
	mins := int(sec) / 60
	rem := sec - float64(mins*60)
	if math.Abs(rem-math.Round(rem)) < 0.005 {
		r := int(math.Round(rem))
		if r == 60 {
			mins++
			r = 0
		}
		return fmt.Sprintf("%d:%02d", mins, r)
	}
	return fmt.Sprintf("%d:%04.1f", mins, rem)
}

// IsLosslessExt returns true for uncompressed/lossless audio formats that should be auto-transcoded to MP3.
func IsLosslessExt(path string) bool {
	switch strings.ToLower(filepath.Ext(path)) {
	case ".wav", ".wave", ".flac", ".aif", ".aiff":
		return true
	default:
		return false
	}
}

var slugRe = regexp.MustCompile(`[^a-zA-Z0-9_-]+`)

func sanitizeID(s, fallback string) string {
	s = strings.TrimSpace(s)
	s = slugRe.ReplaceAllString(s, "-")
	s = strings.Trim(s, "-_")
	if s == "" {
		return fallback
	}
	return s
}

func roundTo(v float64, decimals int) float64 {
	pow := math.Pow(10, float64(decimals))
	return math.Round(v*pow) / pow
}

// ResolvePlan resolves paths, auto-transcodes lossless audio to temp MP3s, probes durations,
// computes loudness trims (for levels=match), checks common playable ranges, and builds metadata.audioReview.
func ResolvePlan(req RequestSpec, opts ResolveOptions) (*Plan, error) {
	if len(req.Groups) == 0 {
		return nil, fmt.Errorf("at least one audio comparison group is required")
	}
	baseDir := opts.BaseDir
	if baseDir == "" {
		if wd, err := os.Getwd(); err == nil {
			baseDir = wd
		}
	}
	ffprobeBin := opts.FFprobeBin
	if ffprobeBin == "" {
		ffprobeBin = "ffprobe"
	}
	ffmpegBin := opts.FFmpegBin
	if ffmpegBin == "" {
		ffmpegBin = "ffmpeg"
	}
	probeFn := opts.ProbeFn
	if probeFn == nil {
		probeFn = func(p string) (ProbeInfo, error) {
			return ProbeAudio(ffprobeBin, p)
		}
	}
	loudnessFn := opts.LoudnessFn
	if loudnessFn == nil {
		loudnessFn = func(p string, startSec, durationSec float64) (LoudnessInfo, error) {
			return MeasureLoudness(ffmpegBin, p, startSec, durationSec)
		}
	}
	transcodeFn := opts.TranscodeFn
	if transcodeFn == nil {
		transcodeFn = func(src, dst string) error {
			return TranscodeToMP3(ffmpegBin, src, dst)
		}
	}
	progress := opts.ProgressW
	if progress == nil {
		progress = func(string, ...any) {}
	}

	plan := &Plan{
		Title:       strings.TrimSpace(req.Title),
		Project:     strings.TrimSpace(req.Project),
		Description: strings.TrimSpace(req.Description),
		Metadata: AudioReviewMetadata{
			Version: 1,
			Groups:  make([]ResolvedGroup, 0, len(req.Groups)),
		},
	}
	if plan.Title == "" {
		plan.Title = "Audio Comparison"
	}

	// Ensure cleanup if an error happens midway.
	ok := false
	defer func() {
		if !ok {
			plan.Cleanup()
		}
	}()

	ensureTempDir := func() (string, error) {
		if plan.tempDir != "" {
			return plan.tempDir, nil
		}
		d, err := os.MkdirTemp("", "studio-audio-review-*")
		if err != nil {
			return "", fmt.Errorf("create temp transcode dir: %w", err)
		}
		plan.tempDir = d
		return d, nil
	}

	// Deduplicate uploads across groups if multiple takes reference the same source file.
	type preparedFile struct {
		storedName string
		uploadPath string
		transcoded bool
		probe      ProbeInfo
	}
	preparedByAbs := map[string]*preparedFile{}
	usedStoredNames := map[string]bool{}
	seenGroupIDs := map[string]bool{}

	for gi, g := range req.Groups {
		if len(g.Takes) == 0 {
			return nil, fmt.Errorf("group %d (%q) must have at least one take", gi+1, g.ID)
		}
		gid := sanitizeID(g.ID, fmt.Sprintf("group-%d", gi+1))
		if seenGroupIDs[gid] {
			return nil, fmt.Errorf("duplicate group id %q", gid)
		}
		seenGroupIDs[gid] = true

		levels := strings.ToLower(strings.TrimSpace(g.Levels))
		if levels == "" {
			levels = "preserve"
		}
		if levels != "preserve" && levels != "match" {
			return nil, fmt.Errorf("group %q: invalid levels %q (expected preserve or match)", gid, levels)
		}

		groupOrigin := 0.0
		if g.Origin != nil {
			groupOrigin = float64(*g.Origin)
		}
		if groupOrigin < 0 {
			return nil, fmt.Errorf("group %q: origin must be >= 0", gid)
		}

		gTitle := strings.TrimSpace(g.Title)
		if gTitle == "" {
			if len(req.Groups) == 1 {
				gTitle = plan.Title
			} else {
				gTitle = gid
			}
		}

		rg := ResolvedGroup{
			ID:       gid,
			Title:    gTitle,
			Question: strings.TrimSpace(g.Question),
			Levels:   levels,
			Origin:   roundTo(groupOrigin, 3),
			Takes:    make([]ResolvedTake, 0, len(g.Takes)),
		}
		if g.Loop != nil {
			if g.Loop.End <= g.Loop.Start {
				return nil, fmt.Errorf("group %q: loop end (%.3f) must exceed start (%.3f)", gid, g.Loop.End, g.Loop.Start)
			}
			rg.Loop = &RangeSpan{
				Start: roundTo(g.Loop.Start, 3),
				End:   roundTo(g.Loop.End, 3),
			}
		}
		for _, m := range g.Marks {
			rg.Marks = append(rg.Marks, ResolvedMark{
				At:    roundTo(float64(m.At), 3),
				Label: strings.TrimSpace(m.Label),
			})
		}

		seenTakeIDs := map[string]bool{}
		takeUploadPaths := make([]string, 0, len(g.Takes))

		for ti, tk := range g.Takes {
			rawFile := strings.TrimSpace(tk.File)
			if rawFile == "" {
				return nil, fmt.Errorf("group %q take %d: file path is required", gid, ti+1)
			}
			absPath := rawFile
			if !filepath.IsAbs(absPath) {
				absPath = filepath.Join(baseDir, rawFile)
			}
			absPath, err := filepath.Abs(absPath)
			if err != nil {
				return nil, fmt.Errorf("group %q take %q: resolve path %q: %w", gid, tk.ID, rawFile, err)
			}
			info, err := os.Stat(absPath)
			if err != nil || info.IsDir() {
				return nil, fmt.Errorf("group %q take %q: audio file not found: %s", gid, tk.ID, absPath)
			}

			defaultTakeID := strings.TrimSuffix(filepath.Base(absPath), filepath.Ext(absPath))
			tid := sanitizeID(tk.ID, sanitizeID(defaultTakeID, fmt.Sprintf("take-%d", ti+1)))
			if seenTakeIDs[tid] {
				return nil, fmt.Errorf("group %q: duplicate take id %q", gid, tid)
			}
			seenTakeIDs[tid] = true

			label := strings.TrimSpace(tk.Label)
			if label == "" {
				if strings.TrimSpace(tk.ID) != "" {
					label = strings.TrimSpace(tk.ID)
				} else {
					label = defaultTakeID
				}
			}

			takeOrigin := groupOrigin
			if tk.Origin != nil {
				takeOrigin = float64(*tk.Origin)
				if takeOrigin < 0 {
					return nil, fmt.Errorf("group %q take %q: origin must be >= 0", gid, tid)
				}
			}

			pf, alreadyPrepared := preparedByAbs[absPath]
			if !alreadyPrepared {
				ext := strings.ToLower(filepath.Ext(absPath))
				transcode := !opts.NoTranscode && IsLosslessExt(absPath)
				targetExt := ext
				if transcode {
					targetExt = ".mp3"
				}
				if targetExt == "" {
					targetExt = ".mp3"
				}
				storedName := fmt.Sprintf("%s__%s%s", gid, tid, targetExt)
				if usedStoredNames[storedName] {
					for n := 2; ; n++ {
						cand := fmt.Sprintf("%s__%s-%d%s", gid, tid, n, targetExt)
						if !usedStoredNames[cand] {
							storedName = cand
							break
						}
					}
				}
				usedStoredNames[storedName] = true

				uploadPath := absPath
				if transcode {
					td, err := ensureTempDir()
					if err != nil {
						return nil, err
					}
					dst := filepath.Join(td, storedName)
					progress("transcoding %s -> %s (MP3)...\n", filepath.Base(absPath), storedName)
					if err := transcodeFn(absPath, dst); err != nil {
						return nil, fmt.Errorf("group %q take %q: transcode %s to MP3: %w", gid, tid, absPath, err)
					}
					uploadPath = dst
				}

				probe, err := probeFn(uploadPath)
				if err != nil {
					return nil, fmt.Errorf("group %q take %q: probe audio %s: %w", gid, tid, uploadPath, err)
				}
				if probe.Duration <= 0 {
					return nil, fmt.Errorf("group %q take %q: audio duration is 0 (%s)", gid, tid, absPath)
				}

				pf = &preparedFile{
					storedName: storedName,
					uploadPath: uploadPath,
					transcoded: transcode,
					probe:      probe,
				}
				preparedByAbs[absPath] = pf
				plan.Uploads = append(plan.Uploads, PlannedUpload{
					StoredName:   storedName,
					UploadPath:   uploadPath,
					OriginalPath: absPath,
					Transcoded:   transcode,
				})
			}

			rt := ResolvedTake{
				ID:           tid,
				Label:        label,
				File:         pf.storedName,
				OriginalFile: filepath.Base(absPath),
				Origin:       roundTo(takeOrigin, 3),
				Duration:     roundTo(pf.probe.Duration, 3),
				Gain:         1.0,
				GainDB:       0.0,
				Transcoded:   pf.transcoded,
				Note:         strings.TrimSpace(tk.Note),
				SampleRate:   pf.probe.SampleRate,
				Channels:     pf.probe.Channels,
				Codec:        pf.probe.Codec,
			}
			rg.Takes = append(rg.Takes, rt)
			takeUploadPaths = append(takeUploadPaths, pf.uploadPath)
		}

		// Compute union playable range & common overlapping range across takes.
		minStart := math.Inf(1)
		maxStart := math.Inf(-1)
		minEnd := math.Inf(1)
		maxEnd := math.Inf(-1)
		for _, rt := range rg.Takes {
			s := rt.Origin
			e := rt.Origin + rt.Duration
			if s < minStart {
				minStart = s
			}
			if s > maxStart {
				maxStart = s
			}
			if e < minEnd {
				minEnd = e
			}
			if e > maxEnd {
				maxEnd = e
			}
		}
		rg.PlayableRange = RangeSpan{
			Start: roundTo(minStart, 3),
			End:   roundTo(maxEnd, 3),
		}
		if minEnd > maxStart {
			rg.CommonRange = &RangeSpan{
				Start: roundTo(maxStart, 3),
				End:   roundTo(minEnd, 3),
			}
		} else {
			w := fmt.Sprintf("group %q: takes have no overlapping song-clock range (union %s..%s)", gid, FormatTime(minStart), FormatTime(maxEnd))
			rg.Warnings = append(rg.Warnings, w)
			plan.Warnings = append(plan.Warnings, w)
		}

		if len(rg.Takes) > 1 {
			if maxEnd-minEnd > UnequalTailWarnSec {
				w := fmt.Sprintf("group %q: unequal take tails (shortest ends at %s, longest at %s); shorter takes will play silence past their end", gid, FormatTime(minEnd), FormatTime(maxEnd))
				rg.Warnings = append(rg.Warnings, w)
				plan.Warnings = append(plan.Warnings, w)
			}
			if maxStart-minStart > UnequalTailWarnSec {
				w := fmt.Sprintf("group %q: unequal take starts (earliest %s, latest %s); later takes will play silence before their origin", gid, FormatTime(minStart), FormatTime(maxStart))
				rg.Warnings = append(rg.Warnings, w)
				plan.Warnings = append(plan.Warnings, w)
			}
		}

		if rg.Loop != nil {
			if rg.Loop.Start < minStart-0.01 || rg.Loop.End > maxEnd+0.01 {
				w := fmt.Sprintf("group %q: loop %s..%s extends outside playable range %s..%s", gid, FormatTime(rg.Loop.Start), FormatTime(rg.Loop.End), FormatTime(minStart), FormatTime(maxEnd))
				rg.Warnings = append(rg.Warnings, w)
				plan.Warnings = append(plan.Warnings, w)
			} else if rg.CommonRange != nil && (rg.Loop.Start < rg.CommonRange.Start-0.01 || rg.Loop.End > rg.CommonRange.End+0.01) {
				w := fmt.Sprintf("group %q: loop %s..%s extends beyond common take range %s..%s; shorter takes will go silent in uncovered regions", gid, FormatTime(rg.Loop.Start), FormatTime(rg.Loop.End), FormatTime(rg.CommonRange.Start), FormatTime(rg.CommonRange.End))
				rg.Warnings = append(rg.Warnings, w)
				plan.Warnings = append(plan.Warnings, w)
			}
		}

		// Compute matched loudness trims over the loop window (if set) or common overlapping range.
		if levels == "match" {
			var winStart, winEnd float64
			hasWindow := false
			if rg.Loop != nil {
				winStart, winEnd = rg.Loop.Start, rg.Loop.End
				hasWindow = true
			} else if rg.CommonRange != nil {
				winStart, winEnd = rg.CommonRange.Start, rg.CommonRange.End
				hasWindow = true
			}

			measurements := make([]LoudnessInfo, len(rg.Takes))
			for ti, rt := range rg.Takes {
				fileStart := 0.0
				fileDur := rt.Duration
				if hasWindow {
					ovStart := math.Max(winStart, rt.Origin)
					ovEnd := math.Min(winEnd, rt.Origin+rt.Duration)
					if ovEnd-ovStart >= 0.4 {
						fileStart = ovStart - rt.Origin
						fileDur = ovEnd - ovStart
					}
				}
				progress("measuring loudness for %s/%s (%.1fs..%.1fs)...\n", gid, rt.ID, fileStart, fileStart+fileDur)
				m, err := loudnessFn(takeUploadPaths[ti], fileStart, fileDur)
				if err != nil {
					return nil, fmt.Errorf("group %q take %q: measure loudness: %w", gid, rt.ID, err)
				}
				measurements[ti] = m
				if m.Valid {
					lv := roundTo(m.LUFS, 2)
					pv := roundTo(m.TruePeakDB, 2)
					rg.Takes[ti].LUFS = &lv
					rg.Takes[ti].TruePeakDB = &pv
				}
			}

			gainsDB, matchWarnings := ComputeMatchedGains(rg.Takes, measurements)
			for _, w := range matchWarnings {
				msg := fmt.Sprintf("group %q: %s", gid, w)
				rg.Warnings = append(rg.Warnings, msg)
				plan.Warnings = append(plan.Warnings, msg)
			}
			for ti, db := range gainsDB {
				rg.Takes[ti].GainDB = roundTo(db, 2)
				rg.Takes[ti].Gain = roundTo(math.Pow(10, db/20.0), 4)
			}
		}

		plan.Metadata.Groups = append(plan.Metadata.Groups, rg)
	}

	ok = true
	return plan, nil
}

// ComputeMatchedGains calculates constant dB loudness trims across takes with shared peak headroom.
// All takes share a common attenuation shift if any take's matched peak would exceed SharedPeakCeilingDBTP,
// preserving relative matched loudness while keeping dynamics intact and avoiding clipping.
func ComputeMatchedGains(takes []ResolvedTake, info []LoudnessInfo) ([]float64, []string) {
	gains := make([]float64, len(takes))
	var warnings []string

	var validLUFS []float64
	for i, m := range info {
		if m.Valid && m.LUFS > -65.0 {
			validLUFS = append(validLUFS, m.LUFS)
		} else {
			warnings = append(warnings, fmt.Sprintf("take %q is near-silent or unmeasurable for loudness matching; keeping 0 dB trim", takes[i].ID))
		}
	}
	if len(validLUFS) == 0 {
		return gains, warnings
	}

	// Target the median LUFS across measurable takes to minimize total gain excursions.
	sorted := append([]float64(nil), validLUFS...)
	sort.Float64s(sorted)
	mid := len(sorted) / 2
	targetLUFS := sorted[mid]
	if len(sorted)%2 == 0 {
		targetLUFS = (sorted[mid-1] + sorted[mid]) / 2.0
	}

	for i, m := range info {
		if !m.Valid || m.LUFS <= -65.0 {
			gains[i] = 0
			continue
		}
		delta := targetLUFS - m.LUFS
		if delta > MaxLoudnessBoostDB {
			warnings = append(warnings, fmt.Sprintf("take %q loudness boost clamped from +%.1f dB to +%.1f dB", takes[i].ID, delta, MaxLoudnessBoostDB))
			delta = MaxLoudnessBoostDB
		} else if delta < -MaxLoudnessBoostDB {
			warnings = append(warnings, fmt.Sprintf("take %q loudness cut clamped from %.1f dB to -%.1f dB", takes[i].ID, delta, MaxLoudnessBoostDB))
			delta = -MaxLoudnessBoostDB
		}
		gains[i] = delta
	}

	// Shared peak headroom: ensure no take exceeds SharedPeakCeilingDBTP after trim.
	maxProjectedPeak := math.Inf(-1)
	for i, m := range info {
		if !m.Valid {
			continue
		}
		projected := m.TruePeakDB + gains[i]
		if projected > maxProjectedPeak {
			maxProjectedPeak = projected
		}
	}
	if !math.IsInf(maxProjectedPeak, -1) && maxProjectedPeak > SharedPeakCeilingDBTP {
		sharedCut := SharedPeakCeilingDBTP - maxProjectedPeak
		for i := range gains {
			gains[i] += sharedCut
		}
	}

	return gains, warnings
}

// ProbeAudio runs ffprobe to extract duration, sample rate, channel count, and codec name.
func ProbeAudio(ffprobeBin, path string) (ProbeInfo, error) {
	cmd := exec.Command(ffprobeBin,
		"-v", "quiet",
		"-print_format", "json",
		"-show_format",
		"-show_streams",
		"-select_streams", "a:0",
		path,
	)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return ProbeInfo{}, fmt.Errorf("ffprobe failed (%v): %s", err, strings.TrimSpace(stderr.String()))
	}
	var parsed struct {
		Streams []struct {
			CodecName  string `json:"codec_name"`
			SampleRate string `json:"sample_rate"`
			Channels   int    `json:"channels"`
			Duration   string `json:"duration"`
		} `json:"streams"`
		Format struct {
			Duration string `json:"duration"`
		} `json:"format"`
	}
	if err := json.Unmarshal(stdout.Bytes(), &parsed); err != nil {
		return ProbeInfo{}, fmt.Errorf("parse ffprobe JSON: %w", err)
	}
	var out ProbeInfo
	if len(parsed.Streams) > 0 {
		st := parsed.Streams[0]
		out.Codec = st.CodecName
		out.Channels = st.Channels
		out.SampleRate, _ = strconv.Atoi(st.SampleRate)
		if st.Duration != "" {
			out.Duration, _ = strconv.ParseFloat(st.Duration, 64)
		}
	}
	if out.Duration <= 0 && parsed.Format.Duration != "" {
		out.Duration, _ = strconv.ParseFloat(parsed.Format.Duration, 64)
	}
	return out, nil
}

// TranscodeToMP3 converts a lossless audio file to a high-quality VBR MP3 using ffmpeg.
func TranscodeToMP3(ffmpegBin, srcPath, dstPath string) error {
	cmd := exec.Command(ffmpegBin,
		"-hide_banner",
		"-loglevel", "error",
		"-y",
		"-i", srcPath,
		"-vn",
		"-c:a", "libmp3lame",
		"-q:a", "2",
		dstPath,
	)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("ffmpeg transcode failed (%v): %s", err, strings.TrimSpace(stderr.String()))
	}
	return nil
}

var (
	eburIntegratedRe = regexp.MustCompile(`(?m)^\s*I:\s*(-?[0-9]+(?:\.[0-9]+)?)\s*LUFS`)
	eburTruePeakRe   = regexp.MustCompile(`(?m)^\s*Peak:\s*(-?[0-9]+(?:\.[0-9]+)?)\s*dBFS`)
)

// ParseEBUR128Summary extracts Integrated LUFS and True Peak dBFS from ffmpeg's ebur128 stderr output.
func ParseEBUR128Summary(stderr string) LoudnessInfo {
	// Scope to the Summary section if present so we don't match per-frame lines.
	section := stderr
	if idx := strings.LastIndex(stderr, "Summary:"); idx >= 0 {
		section = stderr[idx:]
	}
	im := eburIntegratedRe.FindStringSubmatch(section)
	pm := eburTruePeakRe.FindStringSubmatch(section)
	if len(im) < 2 || len(pm) < 2 {
		return LoudnessInfo{Valid: false}
	}
	lufs, err1 := strconv.ParseFloat(im[1], 64)
	peak, err2 := strconv.ParseFloat(pm[1], 64)
	if err1 != nil || err2 != nil || math.IsNaN(lufs) || math.IsNaN(peak) {
		return LoudnessInfo{Valid: false}
	}
	return LoudnessInfo{
		LUFS:       lufs,
		TruePeakDB: peak,
		Valid:      true,
	}
}

// MeasureLoudness measures EBU R128 integrated loudness and true peak over [startSec, startSec+durationSec].
func MeasureLoudness(ffmpegBin, path string, startSec, durationSec float64) (LoudnessInfo, error) {
	args := []string{"-hide_banner", "-nostats"}
	if startSec > 0.001 {
		args = append(args, "-ss", strconv.FormatFloat(startSec, 'f', 3, 64))
	}
	if durationSec > 0.001 {
		args = append(args, "-t", strconv.FormatFloat(durationSec, 'f', 3, 64))
	}
	args = append(args, "-i", path, "-vn", "-af", "ebur128=peak=true", "-f", "null", "-")

	cmd := exec.Command(ffmpegBin, args...)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return LoudnessInfo{}, fmt.Errorf("ffmpeg ebur128 failed (%v): %s", err, strings.TrimSpace(stderr.String()))
	}
	return ParseEBUR128Summary(stderr.String()), nil
}
