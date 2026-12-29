package glb

import (
	"bytes"
	"encoding/binary"
	"strings"
	"testing"
)

func buildTestGLB(jsonText string) []byte {
	jsonBody := []byte(jsonText)
	for len(jsonBody)%4 != 0 {
		jsonBody = append(jsonBody, ' ')
	}
	totalLen := 12 + 8 + len(jsonBody)
	var buf bytes.Buffer
	_ = binary.Write(&buf, binary.LittleEndian, uint32(magicGLTF))
	_ = binary.Write(&buf, binary.LittleEndian, uint32(2))
	_ = binary.Write(&buf, binary.LittleEndian, uint32(totalLen))
	_ = binary.Write(&buf, binary.LittleEndian, uint32(len(jsonBody)))
	_ = binary.Write(&buf, binary.LittleEndian, uint32(chunkJSON))
	buf.Write(jsonBody)
	return buf.Bytes()
}

func TestLintFoliageMaterials(t *testing.T) {
	// Strictly matte alpha-masked foliage passes with zero warnings.
	matte := buildTestGLB(`{"asset":{"version":"2.0"},"materials":[{"name":"leaves","alphaMode":"MASK","pbrMetallicRoughness":{"roughnessFactor":1.0,"metallicFactor":0.0}}]}`)
	warns, err := LintFoliageBytes(matte)
	if err != nil {
		t.Fatalf("LintFoliageBytes(matte): %v", err)
	}
	if len(warns) != 0 {
		t.Fatalf("expected 0 warnings for matte foliage, got %+v", warns)
	}

	// Shiny or metallic alpha-masked foliage (including omitted metallicFactor defaulting to 1.0) triggers warnings.
	glossy := buildTestGLB(`{"asset":{"version":"2.0"},"materials":[
		{"name":"crown","alphaMode":"MASK","pbrMetallicRoughness":{"roughnessFactor":0.7,"metallicFactor":0.1}},
		{"name":"default_metal","alphaMode":"MASK","pbrMetallicRoughness":{"roughnessFactor":1.0}},
		{"name":"wood","alphaMode":"OPAQUE","pbrMetallicRoughness":{"roughnessFactor":0.5,"metallicFactor":0.5}}
	]}`)
	warns, err = LintFoliageBytes(glossy)
	if err != nil {
		t.Fatalf("LintFoliageBytes(glossy): %v", err)
	}
	if len(warns) != 3 {
		t.Fatalf("expected 3 warnings (crown roughness, crown metallic, default_metal omitted metallic), got %d: %+v", len(warns), warns)
	}
	if !strings.Contains(warns[0].Message, "roughnessFactor=0.70") {
		t.Errorf("unexpected first warning: %s", warns[0].Message)
	}
	if !strings.Contains(warns[2].Message, "defaults to 1.0") {
		t.Errorf("expected omitted metallicFactor explanation, got: %s", warns[2].Message)
	}

	// InspectBytes surfaces the same material warnings on Report.
	rep, err := InspectBytes(glossy)
	if err != nil {
		t.Fatalf("InspectBytes: %v", err)
	}
	if len(rep.Warnings) != 3 {
		t.Fatalf("expected Report.Warnings to include 3 foliage warnings, got %+v", rep.Warnings)
	}
}
