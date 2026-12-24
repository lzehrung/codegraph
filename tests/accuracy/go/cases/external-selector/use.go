package external

import "path/filepath"

func parent(name string) string { return filepath.Dir(name) }
