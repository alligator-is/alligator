package alligator

// Limits of a container for node.load.* (SPEC 12.5, PLANUNG KP2): Docker, Kubernetes and systemd
// limit CPU and RAM with a control group (cgroup v2, Linux). /proc/stat and /proc/meminfo know
// nothing of them, they describe the whole machine.
//
// Same in TS (cgroup.ts) and Rust (cgroup.rs); vectors/cgroup.json.

import (
	"math"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
)

// cgroupCPU is a CPU limit: how many cores and the time used so far in µs.
type cgroupCPU struct {
	cores float64
	usage uint64
}

// cgroupNow reads the limits of this process; nothing without a limit.
func cgroupNow() ([]cgroupCPU, *uint64) {
	if runtime.GOOS != "linux" {
		return nil, nil
	}
	self, err := os.ReadFile("/proc/self/cgroup")
	if err != nil {
		return nil, nil
	}
	return readCgroup("/sys/fs/cgroup", string(self))
}

// readCgroup reads the limits that hold for a process: its own group and those above it. self is
// the content of /proc/self/cgroup. Returns the CPU limits and the RAM in bytes that the tightest
// limit still leaves (nil without one). In a container the path in self may be one of the
// machine that is not visible here: then its group is root itself.
func readCgroup(root, self string) (cpu []cgroupCPU, ram *uint64) {
	own, found := "", false
	for _, l := range strings.Split(self, "\n") {
		if p, ok := strings.CutPrefix(l, "0::"); ok {
			own, found = p, true
		}
	}
	if !found {
		return nil, nil // cgroup v1
	}
	if !strings.HasPrefix(own, "/") || strings.Contains(own+"/", "/../") {
		own = "/"
	} else if st, err := os.Stat(filepath.Join(root, own)); err != nil || !st.IsDir() {
		own = "/"
	}
	for p := path.Clean(own); ; p = path.Dir(p) {
		read := func(file string) string {
			b, _ := os.ReadFile(filepath.Join(root, p, file))
			return string(b)
		}
		if f := strings.Fields(read("cpu.max")); len(f) == 2 {
			quota, ok1 := cgroupNumber(f[0]) // "max": no limit
			period, ok2 := cgroupNumber(f[1])
			usage, ok3 := cgroupStat(read("cpu.stat"), "usage_usec")
			if ok1 && ok2 && ok3 && quota > 0 && period > 0 {
				cpu = append(cpu, cgroupCPU{float64(quota) / float64(period), usage})
			}
		}
		limit, ok1 := cgroupNumber(strings.TrimSpace(read("memory.max")))
		used, ok2 := cgroupNumber(strings.TrimSpace(read("memory.current")))
		if ok1 && ok2 {
			// file cache that nobody has used for a while: the system frees it when it needs room
			cache, _ := cgroupStat(read("memory.stat"), "inactive_file")
			free := limit - min(limit, used-min(used, cache))
			if ram == nil || free < *ram {
				ram = &free
			}
		}
		if p == "/" {
			return cpu, ram
		}
	}
}

// machineCores counts the cores /proc/stat adds up; only needed with a CPU limit.
func machineCores() int {
	b, _ := os.ReadFile("/proc/stat")
	n := 0
	for _, l := range strings.Split(string(b), "\n") {
		if len(l) > 3 && l[:3] == "cpu" && l[3] >= '0' && l[3] <= '9' {
			n++
		}
	}
	return n
}

func cgroupNumber(s string) (uint64, bool) {
	n, err := strconv.ParseUint(s, 10, 53)
	return n, err == nil
}

// cgroupStat is a value from lines like "usage_usec 1234".
func cgroupStat(s, key string) (uint64, bool) {
	for _, l := range strings.Split(s, "\n") {
		if v, ok := strings.CutPrefix(l, key+" "); ok {
			return cgroupNumber(strings.TrimSpace(v))
		}
	}
	return 0, false
}

// freeCPUShare: free CPU in percent, rounded down to 10. idle is the idle share of all cores of the
// machine (0 to 1) within the last secs seconds. With limits the percentage is of what the
// tightest one allows, and only as much is free as the machine really has left.
func freeCPUShare(idle float64, cores int, before, after []cgroupCPU, secs float64) uint64 {
	share := idle
	if len(after) > 0 && len(after) == len(before) && secs > 0 && cores > 0 {
		free, all := idle*float64(cores), float64(cores)
		for i, l := range after {
			used := (float64(l.usage) - float64(before[i].usage)) / 1e6 / secs
			free, all = min(free, l.cores-used), min(all, l.cores)
		}
		share = free/all + 1e-9
	}
	return uint64(math.Floor(100*min(max(share, 0), 1)/10)) * 10
}
