package qualifier

import "net/http"

func Dir(name string, _ bool) http.FileSystem { return http.Dir(name) }
