package alligator

// readableByOthers: under Windows the mode says nothing about the rights.
func readableByOthers(string) bool { return false }
