package short

import "path/filepath"

func parent(name string) string {
	return filepath.Dir(name) // @goto not_found=Dir @not-ref projectDir
}
