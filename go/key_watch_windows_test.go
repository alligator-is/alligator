package alligator

import (
	"syscall"
	"testing"
)

// openAlone opens the file so that nobody else can open or replace it; the result closes it again.
func openAlone(t *testing.T, file string) func() {
	t.Helper()
	name, err := syscall.UTF16PtrFromString(file)
	if err != nil {
		t.Fatal(err)
	}
	h, err := syscall.CreateFile(name, syscall.GENERIC_READ, 0, nil, syscall.OPEN_EXISTING, syscall.FILE_ATTRIBUTE_NORMAL, 0)
	if err != nil {
		t.Fatal(err)
	}
	return func() {
		t.Helper()
		if err := syscall.CloseHandle(h); err != nil {
			t.Fatal(err)
		}
	}
}

// A file that another program has open can neither be read nor replaced on Windows: both are made up
// for with the next look, although the file has not changed again.
func TestKeyWatchFileInUse(t *testing.T) {
	x := watchStart(t)
	now := x.clock.ms.Load()
	watchSave(t, x.file, watchRenewed(t, CreateKeyRing("one"), "two", now, RenewalChange{}))
	free := openAlone(t, x.file)
	x.look(t, "nobody else may open it")
	free()
	x.look(t, "free again", "changed")
	// and the other way round: news that is to be written
	free = openAlone(t, x.file)
	renewKeys(t, "three", now+1, RenewalChange{Out: [][]byte{peerOf(5)}}, x.keys)
	x.calls = nil
	KeysChanged(x.w)
	wantEqual(t, "what follows from it is done all the same", x.calls, []string{"changed"})
	x.look(t, "still open elsewhere")
	free()
	x.look(t, "free again, only to be written")
	x.inFile(t, "written afterwards")
}
