package alligator

// The daily files of the audit log (SPEC 9.3, 11.4, 14.3, PLANUNG LF5, LF6): <dir>/YYYY-MM-DD
// (UTC) with the entries as a CBOR sequence. A day takes a limited number of bytes. Reading and
// cleaning up go file by file, and a day whose IP addresses are all truncated is not read again:
// <dir>/truncated names the last one. audit.go keeps the log. Same in js/src/audit-days.ts and
// rust/src/audit_days.rs.

import (
	"bytes"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

const (
	// AuditMemory: entries in memory (for admin.log without a folder).
	AuditMemory = 10_000

	auditDay = 24 * time.Hour
	dayMs    = int64(auditDay / time.Millisecond)
	// truncatedFile names the last day whose IP addresses are all truncated.
	truncatedFile = "truncated"
)

// dayFiles is where entries go: daily files in dir, or only the memory. Under AuditLog.mu.
type dayFiles struct {
	dir string
	// entries are the latest ones, at most AuditMemory.
	entries []AuditEntry
	// day is the day written last, bytes its size.
	day   string
	bytes int
	// truncated: every day up to this one is truncated; "" = none.
	truncated string
}

// auditPeriods are the retention periods in ms (14.3).
type auditPeriods struct{ keepMs, ipMs int64 }

// dayName is the name of the daily file for a time, YYYY-MM-DD in UTC.
func dayName(t int64) string {
	return time.UnixMilli(max(t, 0)).UTC().Format(time.DateOnly)
}

// dayStart is the start of a day in ms; false if the name is not one of a daily file.
func dayStart(name string) (int64, bool) {
	t, err := time.Parse(time.DateOnly, name)
	return t.UnixMilli(), err == nil
}

// openDays opens the daily files in dir (the folder exists), or an empty memory.
func openDays(dir string) dayFiles {
	d := dayFiles{dir: dir}
	if dir != "" {
		raw, _ := os.ReadFile(filepath.Join(dir, truncatedFile)) // none yet: every day is read once
		if name := strings.TrimSpace(string(raw)); isDayName(name) {
			d.truncated = name
		}
	}
	return d
}

func isDayName(name string) bool {
	_, ok := dayStart(name)
	return ok
}

// replaceFile writes a file next to it and renames it; false if that failed: errors of the log
// never stop the node (9.3).
func replaceFile(file string, data []byte) bool {
	return os.WriteFile(file+".tmp", data, 0o600) == nil && os.Rename(file+".tmp", file) == nil
}

func setTruncated(d *dayFiles, name string) {
	if d.truncated == name {
		return
	}
	d.truncated = name
	if d.dir != "" {
		replaceFile(filepath.Join(d.dir, truncatedFile), []byte(name+"\n"))
	}
}

// appendDay appends an entry to the file of its day; false if the day has no room for it below
// limit bytes or it cannot be written. After the first entry without room the day is full.
func appendDay(d *dayFiles, e AuditEntry, limit int) bool {
	day := dayName(e.Time)
	if d.day != day {
		d.day, d.bytes = day, 0
		if d.dir != "" {
			if s, err := os.Stat(filepath.Join(d.dir, day)); err == nil {
				d.bytes = int(s.Size())
			}
		}
	}
	b := encodeEntry(e)
	if d.bytes+len(b) > limit {
		d.bytes = limit
		return false
	}
	if d.dir != "" {
		// a clock that was set back: this day has whole addresses again
		if day <= d.truncated {
			start, _ := dayStart(day)
			setTruncated(d, dayName(start-dayMs))
		}
		if file := filepath.Join(d.dir, day); !appendFile(file, b) {
			// failed half way: without the half entry, behind it nothing would be readable
			os.Truncate(file, int64(d.bytes))
			return false
		}
	}
	d.bytes += len(b)
	d.entries = append(d.entries, e)
	if len(d.entries) > AuditMemory {
		d.entries = slices.Clone(d.entries[len(d.entries)-AuditMemory:])
	}
	return true
}

func appendFile(file string, b []byte) bool {
	f, err := os.OpenFile(file, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return false
	}
	_, err = f.Write(b)
	return f.Close() == nil && err == nil
}

// listDays are the names of the daily files from the day of since on, ascending; empty without a
// folder.
func listDays(d *dayFiles, since int64) []string {
	if d.dir == "" {
		return nil
	}
	first := dayName(since)
	files, _ := os.ReadDir(d.dir) // sorted by name
	var out []string
	for _, f := range files {
		if name := f.Name(); name >= first && isDayName(name) {
			out = append(out, name)
		}
	}
	return out
}

// readDay are the entries of one day with Time >= since; a file with a broken end up to the first
// broken entry.
func readDay(d *dayFiles, day string, since int64) []AuditEntry {
	raw, err := os.ReadFile(filepath.Join(d.dir, day))
	if err != nil {
		return nil
	}
	return entriesSince(entriesOf(raw), since)
}

func entriesOf(raw []byte) []AuditEntry {
	var out []AuditEntry
	for _, v := range DecodeSequencePrefix(raw) {
		if e, ok := AuditEntryFromValue(v); ok {
			out = append(out, e)
		}
	}
	return out
}

// entriesSince: a new list with the entries with Time >= since.
func entriesSince(list []AuditEntry, since int64) []AuditEntry {
	var out []AuditEntry
	for _, e := range list {
		if e.Time >= since {
			out = append(out, e)
		}
	}
	return out
}

// keptEntry is the entry as it may stay at now: false once it is too old, with a truncated IP
// address when due.
func keptEntry(e AuditEntry, now int64, p auditPeriods) (AuditEntry, bool) {
	if now-e.Time > p.keepMs {
		return e, false
	}
	if e.IP != "" && now-e.Time > p.ipMs {
		e.IP = TruncateIP(e.IP)
	}
	return e, true
}

// pruneDays enforces the retention periods (14.3), file by file. A day that is too old as a whole
// is deleted without reading it. Only these days are read: today and yesterday (a broken end is
// cut off), those with IP addresses to truncate, and the one whose first entries are too old.
func pruneDays(d *dayFiles, now int64, p auditPeriods) {
	kept := d.entries[:0]
	for _, e := range d.entries {
		if k, ok := keptEntry(e, now, p); ok {
			kept = append(kept, k)
		}
	}
	clear(d.entries[len(kept):])
	d.entries = kept
	if d.dir == "" {
		return
	}
	yesterday := dayName(now - dayMs)
	done, ok := d.truncated, true
	for _, name := range listDays(d, 0) {
		file := filepath.Join(d.dir, name)
		start, _ := dayStart(name)
		if now-(start+dayMs) > p.keepMs {
			os.Remove(file) // in use: the next cleanup tries again
			continue
		}
		due := name > d.truncated && now-start > p.ipMs || now-start > p.keepMs
		if !due && name < yesterday {
			continue
		}
		ok = rewriteDay(file, now, p) && ok
		// all of its entries are older than the period of the IP addresses: never read it again
		if ok && name > done && now-(start+dayMs) > p.ipMs {
			done = name
		}
		if name == d.day {
			d.day = "" // its size may have changed
		}
	}
	setTruncated(d, done)
}

// rewriteDay writes a daily file anew without what is too old and without a broken end (a write
// that was aborted), behind which all later entries of the day would be unreadable. Without a
// readable entry the file goes. False if that failed.
func rewriteDay(file string, now int64, p auditPeriods) bool {
	raw, err := os.ReadFile(file)
	if err != nil {
		return false
	}
	var out []byte
	for _, e := range entriesOf(raw) {
		if k, ok := keptEntry(e, now, p); ok {
			out = append(out, encodeEntry(k)...)
		}
	}
	if len(out) == 0 {
		err := os.Remove(file)
		return err == nil || errors.Is(err, fs.ErrNotExist)
	}
	return bytes.Equal(out, raw) || replaceFile(file, out)
}
