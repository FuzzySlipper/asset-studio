package main

import (
	"reflect"
	"testing"
)

func TestSplitRunArgsPassesStageFlagsThrough(t *testing.T) {
	cases := []struct {
		name       string
		args       []string
		own, stage []string
	}{
		{"no stage args", []string{"asset", "rig"}, []string{"asset", "rig"}, nil},
		{"stage flags", []string{"asset", "proxy-fit", "--apply", "--reg", "0.02"}, []string{"asset", "proxy-fit"}, []string{"--apply", "--reg", "0.02"}},
		{"json after stage flags", []string{"asset", "vdtm-texture", "--erode-px", "4", "--json"}, []string{"asset", "vdtm-texture", "--json"}, []string{"--erode-px", "4"}},
		{"json first", []string{"--json", "asset", "rig", "--x"}, []string{"--json", "asset", "rig"}, []string{"--x"}},
	}
	for _, c := range cases {
		own, stage := splitRunArgs(c.args)
		if !reflect.DeepEqual(own, c.own) || !reflect.DeepEqual(stage, c.stage) {
			t.Errorf("%s: splitRunArgs(%v) = %v, %v; want %v, %v", c.name, c.args, own, stage, c.own, c.stage)
		}
	}
}
