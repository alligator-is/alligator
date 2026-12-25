package alligator

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func TestCgroupVectors(t *testing.T) {
	var v struct {
		Read []struct {
			Name, Self string
			Files      map[string]string
			CPU        [][2]float64
			RAM        *uint64
		}
		CPU []struct {
			Name          string
			Idle, Secs    float64
			Cores         int
			Before, After [][2]float64
			Free          uint64
		}
	}
	readJSON(t, "../spec/vectors/cgroup.json", &v)
	limits := func(in [][2]float64) (out []cgroupCPU) {
		for _, x := range in {
			out = append(out, cgroupCPU{x[0], uint64(x[1])})
		}
		return out
	}
	for _, c := range v.Read {
		root := filepath.Join(t.TempDir(), "cgroup")
		os.Mkdir(root, 0o700)
		for name, text := range c.Files {
			file := filepath.Join(root, name)
			os.MkdirAll(filepath.Dir(file), 0o700)
			if err := os.WriteFile(file, []byte(text), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		cpu, ram := readCgroup(root, c.Self)
		if !reflect.DeepEqual(cpu, limits(c.CPU)) || !reflect.DeepEqual(ram, c.RAM) {
			t.Errorf("%s: %v %v", c.Name, cpu, ram)
		}
	}
	for _, c := range v.CPU {
		if got := freeCPUShare(c.Idle, c.Cores, limits(c.Before), limits(c.After), c.Secs); got != c.Free {
			t.Errorf("%s: %d instead of %d", c.Name, got, c.Free)
		}
	}
	if len(v.Read) < 10 || len(v.CPU) < 5 {
		t.Fatal("vectors missing")
	}
}
