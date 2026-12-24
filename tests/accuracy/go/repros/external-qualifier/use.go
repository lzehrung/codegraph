package qualifier

import (
	"errors"
	"path/filepath"
)

func parent(name string) string {
	dir := filepath.Dir(name)
	return dir
}

func failure() error { return errors.New("outside") }
