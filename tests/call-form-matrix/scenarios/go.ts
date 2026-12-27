/** Go scope and safety scenarios (see `../types.ts`); `go vet` type-checks every program. */
import type { LanguageScenarios } from "../types.js";
import { corpusFiles } from "./corpus.js";

const GO_MOD = "module example.test/s\n\ngo 1.22\n";

export const goScenarios: LanguageScenarios = {
  "local-from-outer": {
    proof: "compiled",
    files: {
      "go.mod": GO_MOD,
      "main.go": `package main

func @[fn]compute(x int) int { return x + 1 }

func run() int {
	@[local]compute := @[use]compute(1)
	return @[after]compute
}

func main() { println(run(), @[u2]compute(2)) }
`,
    },
    uses: { use: "fn", after: "local", u2: "fn" },
    refs: { fn: ["use", "u2"], local: ["after"] },
    renames: [{ of: "fn", to: "total", edits: ["fn", "use", "u2"] }],
  },
  "header-bindings": {
    proof: "compiled",
    files: {
      "go.mod": GO_MOD,
      "main.go": `package main

var @[outer]item = "outer"

func run(xs, ys []int, ch chan int) string {
	total := 0
	for _, @[a]item := range xs {
		total += @[ua]item
	}
	for _, @[b]item := range ys {
		total += @[ub]item
	}
	if @[c]item := total; @[uc]item > 0 {
		total = @[uc2]item
	}
	select {
	case @[d]item := <-ch:
		total += @[ud]item
	default:
	}
	_ = total
	return @[after]item
}

func main() { println(run([]int{1}, []int{2}, make(chan int))) }
`,
    },
    uses: { ua: "a", ub: "b", uc: "c", uc2: "c", ud: "d", after: "outer" },
    refs: { outer: ["after"], a: ["ua"], b: ["ub"], c: ["uc", "uc2"], d: ["ud"] },
    renames: [
      { of: "outer", to: "label", edits: ["outer", "after"] },
      { of: "a", to: "first", edits: ["a", "ua"] },
    ],
  },
  reassignment: {
    proof: "compiled",
    files: corpusFiles("go/short-declarations", {
      named: ["short.go", 5, "err"],
      r6: ["short.go", 6, "err"],
      r7: ["short.go", 7, "err"],
      r8: ["short.go", 8, "err"],
      r11: ["short.go", 11, "err"],
      block: ["short.go", 15, "err"],
      again: ["short.go", 16, "err"],
      r18: ["short.go", 18, "err"],
      body: ["short.go", 40, "err"],
      inner: ["short.go", 42, "err"],
      r43: ["short.go", 43, "err"],
      last: ["short.go", 63, "err"],
    }),
    uses: {
      r6: "named",
      r7: "named",
      r8: "named",
      r11: "named",
      again: ["block", "again"],
      r18: "block",
      r43: "inner",
      last: "body",
    },
    refs: { named: ["r6", "r7", "r8", "r11"], block: ["again", "r18"], inner: ["r43"], body: ["last"] },
    renames: [
      { of: "named", to: "failure", edits: ["named", "r6", "r7", "r8", "r11"] },
      { of: "block", to: "failure", edits: ["block", "again", "r18"] },
    ],
  },
  "two-types": {
    proof: "compiled",
    files: {
      "go.mod": GO_MOD,
      "main.go": `package main

type Runner interface {
	@[iface]Run() string
}

type First struct{}
type Second struct{}

func (First) @[first]Run() string   { return "first" }
func (Second) @[second]Run() string { return "second" }

func run(flag bool) string {
	var w Runner = First{}
	if flag {
		w = Second{}
	}
	return w.@[u]Run()
}

func main() { println(run(false), run(true)) }
`,
    },
    uses: { u: "iface" },
    renames: [
      { of: "first", to: "Start", unsafe: true, edits: ["iface", "first", "second", "u"] },
      { of: "second", to: "Start", unsafe: true, edits: ["iface", "first", "second", "u"] },
    ],
  },
  "type-and-value": {
    proof: "compiled",
    files: {
      "go.mod": GO_MOD,
      "main.go": `package main

type @[type]Logger struct{ prefix string }

func (l @[t0]Logger) @[m]Log(msg string) string { return l.prefix + msg }

type Server struct{ @[field]Logger @[t1]Logger }

func (s Server) Ping() string { return s.@[u1]Logger.@[u2]Log("ping") }

type @[cfg]Config struct{ name string }

type App struct{}

func (App) @[meth]Config() @[t3]Config { return @[c1]Config{name: "app"} }

func main() {
	s := Server{@[k]Logger: @[t4]Logger{prefix: "> "}}
	println(s.Ping(), App{}.@[u3]Config().name)
}
`,
    },
    uses: { t0: "type", t1: "type", u1: "field", u2: "m", t3: "cfg", c1: "cfg", k: "field", t4: "type", u3: "meth" },
    refs: { type: ["t0", "t1", "t4"], field: ["u1", "k"], cfg: ["t3", "c1"], meth: ["u3"] },
    renames: [
      { of: "type", to: "Writer", edits: ["type", "t0", "t1", "t4"] },
      { of: "field", to: "Log1", edits: ["field", "u1", "k"] },
      { of: "cfg", to: "Settings", edits: ["cfg", "t3", "c1"] },
    ],
  },
  "unknown-receiver": {
    proof: "compiled",
    files: {
      "go.mod": GO_MOD,
      "main.go": `package main

type Job struct{}

func (Job) @[run]Run() string { return "job" }

func start(task interface{ @[anon]Run() string }) string {
	return task.@[u]Run()
}

func main() { println(start(Job{})) }
`,
    },
    uses: { u: ["anon", null] },
    refs: { run: { optional: ["u", "anon"] } },
    renames: [{ of: "run", to: "Execute", unsafe: true, edits: ["run", "anon", "u"] }],
  },
  "override-rename": {
    proof: "compiled",
    files: {
      "go.mod": GO_MOD,
      "main.go": `package main

import (
	"fmt"
	"io"
)

type Shape interface {
	@[iface]Area() int
}

type Square struct{}

func (Square) @[impl]Area() int { return 4 }

type Counter struct{ n int }

func (c *Counter) @[ext]Write(p []byte) (int, error) {
	c.n += len(p)
	return len(p), nil
}

func total(s Shape) int { return s.@[u1]Area() }

func main() {
	c := &Counter{}
	var w io.Writer = c
	fmt.Fprint(w, "abc")
	println(total(Square{}), c.n)
}
`,
    },
    uses: { u1: "iface" },
    renames: [
      { of: "impl", to: "Size", edits: ["iface", "impl", "u1"] },
      { of: "ext", to: "Put", unsafe: true },
    ],
  },
  "redeclared-member": {
    proof: "compiled",
    files: {
      "go.mod": GO_MOD,
      "main.go": `package main

type Base struct{}

func (Base) @[base]Name() string { return "base" }

type Child struct {
	Base
	@[field]Name string
}

func main() {
	c := Child{@[k]Name: "child"}
	println(c.@[u1]Name, c.Base.@[u2]Name())
}
`,
    },
    uses: { k: "field", u1: "field", u2: "base" },
    refs: { field: ["k", "u1"], base: ["u2"] },
    renames: [
      { of: "field", to: "Title", edits: ["field", "k", "u1"] },
      { of: "base", to: "ID", edits: ["base", "u2"] },
    ],
  },
  "parameter-names": {
    proof: "compiled",
    files: {
      "go.mod": GO_MOD,
      "main.go": `package main

type @[type]config struct{ @[field]port int }

func start(@[param]config @[t1]config) int { return @[v1]config.@[u1]port }

func newConfig(@[p2]port int) @[t2]config { return @[t3]config{@[k]port: @[v2]port} }

func main() { println(start(newConfig(8080))) }
`,
    },
    uses: { t1: "type", v1: "param", u1: "field", t2: "type", t3: "type", k: "field", v2: "p2" },
    refs: { type: ["t1", "t2", "t3"], field: ["u1", "k"], param: ["v1"], p2: ["v2"] },
    renames: [
      { of: "type", to: "settings", edits: ["type", "t1", "t2", "t3"] },
      { of: "field", to: "addr", edits: ["field", "u1", "k"] },
      { of: "p2", to: "value", edits: ["p2", "v2"] },
    ],
  },
  "neighbour-import": {
    proof: "compiled",
    files: corpusFiles("go/short-declarations", {
      local: ["fs.go", 3, "Dir"],
      u: ["use.go", 6, "Dir"],
    }),
    uses: { u: null },
    refs: { local: [] },
    renames: [{ of: "local", to: "Folder", edits: ["local"] }],
  },
  "re-export": {
    proof: "compiled",
    files: {
      "go.mod": GO_MOD,
      "lib/lib.go": `package lib

func @[load]Load() string { return "lib" }

func @[hidden]helper() string { return "lib private" }

type @[store]Store struct{}

func (Store) Name() string { return "store" }

func Use() string { return @[u0]helper() }
`,
      "api/api.go": `package api

import "example.test/s/lib"

type @[alias]Store = lib.@[r1]Store

var @[var]Fetch = lib.@[r2]Load
`,
      "main.go": `package main

import (
	"example.test/s/api"
	. "example.test/s/lib"
)

func @[own]helper() string { return "own" }

func main() {
	var s api.@[u3]Store
	println(@[u1]Load(), api.@[u2]Fetch(), @[u4]helper(), s.Name(), Use())
}
`,
    },
    uses: { u0: "hidden", r1: "store", r2: "load", u1: "load", u2: "var", u3: ["alias", "store"], u4: "own" },
    refs: { load: ["u1", "r2"], own: ["u4"], hidden: ["u0"] },
    renames: [
      { of: "load", to: "Read", edits: ["load", "u1", "r2"] },
      { of: "own", to: "assist", edits: ["own", "u4"] },
      { of: "hidden", to: "secret", edits: ["hidden", "u0"] },
    ],
  },
  nesting: {
    proof: "compiled",
    files: {
      "go.mod": GO_MOD,
      "main.go": `package main

type @[top]config struct{ @[tf]name string }

func build() string {
	type @[inner]config struct{ @[lf]size int }
	c := @[u1]config{@[k]size: 1}
	return string(rune('0' + c.@[u2]size))
}

func show() string {
	c := @[u3]config{@[k2]name: "x"}
	return c.@[u4]name
}

func main() { println(build(), show()) }
`,
    },
    uses: { u1: "inner", k: "lf", u2: "lf", u3: "top", k2: "tf", u4: "tf" },
    refs: { top: ["u3"], inner: ["u1"] },
    renames: [
      { of: "top", to: "settings", edits: ["top", "u3"] },
      { of: "inner", to: "local", edits: ["inner", "u1"] },
    ],
  },
  "build-variants": {
    proof: "compiled",
    files: corpusFiles("go/build-tag-variables", {
      full: ["store/full.go", 7, "Mode"],
      small: ["store/small.go", 5, "Mode"],
      size: ["store/full.go", 8, "Size"],
      app: ["app/main.go", 5, "Mode"],
      appSize: ["app/main.go", 7, "Size"],
      inSize: ["store/full.go", 13, "Size"],
      same: ["store/use.go", 3, "Mode"],
    }),
    // A build without tags compiles `full.go`, so opening it is defensible; renaming it alone is not.
    uses: { app: ["full", null], same: ["full", null], appSize: "size", inSize: "size" },
    refs: {
      full: { possible: ["app", "same"], optional: ["small"] },
      small: { possible: ["app", "same"], optional: ["full"] },
      size: ["appSize", "inSize"],
    },
    renames: [
      { of: "full", to: "Flavor", unsafe: true, edits: ["full", "small", "app", "same"] },
      { of: "size", to: "Capacity", edits: ["size", "appSize", "inSize"] },
    ],
  },
  "two-meanings": {
    proof: "compiled",
    files: {
      "go.mod": GO_MOD,
      "main.go": `package main

type @[type]Logger struct{}

func (@[r]Logger) @[m]Log() string { return "log" }

type Server struct{ *@[embed]Logger }

func main() {
	s := Server{@[k]Logger: &@[t]Logger{}}
	println(s.@[u1]Logger.@[u2]Log(), s.@[u3]Log())
}
`,
    },
    uses: {
      r: "type",
      embed: ["type", "embed"],
      k: ["type", "embed"],
      t: "type",
      u1: ["type", "embed"],
      u2: "m",
      u3: "m",
    },
    refs: { type: { sites: ["r", "embed", "t"], optional: ["k", "u1"] } },
    renames: [{ of: "type", to: "Writer", edits: ["type", "r", "embed", "k", "u1", "t"] }],
  },
  "two-spellings": "Go spells each identifier one way: it has no escapes and no raw identifiers.",
  "unread-text": {
    proof: "rule",
    files: {
      "go.mod": GO_MOD,
      "main.go": `package main

import (
	"os"
	"text/template"
)

type Page struct{}

func (Page) @[fn]Title() string { return "home" }

func main() {
	// plain @[c]words here
	t := template.Must(template.New("p").Parse("{{.@[s]Title}}"))
	if err := t.Execute(os.Stdout, Page{}); err != nil {
		panic(err)
	}
	println(Page{}.@[u]Title())
}
`,
    },
    uses: { u: "fn", c: null },
    refs: { fn: { sites: ["u"], optional: ["s"] } },
    renames: [{ of: "fn", to: "Heading", unsafe: true, edits: ["fn", "u", "s"] }],
  },
  "broken-line": {
    proof: "rule",
    files: {
      "go.mod": GO_MOD,
      "main.go": `package main

func @[fn]load() int { return 1 }

func run() int {
	y := @[b]load(1 1)
	return @[u]load()
}

func main() { println(run()) }
`,
    },
    broken: true,
    uses: { u: "fn" },
    refs: { fn: { sites: ["u"], possible: ["b"] } },
    renames: [{ of: "fn", to: "read", unsafe: true, edits: ["fn", "b", "u"] }],
  },
  "rename-target": {
    proof: "compiled",
    files: {
      "go.mod": GO_MOD,
      "main.go": `package main

func @[fn]load() string { return "load" }

func fetch() string { return "fetch" }

func run() string {
	read := "local"
	return @[u]load() + read
}

func main() { println(run(), fetch()) }
`,
    },
    uses: { u: "fn" },
    renames: [
      { of: "fn", to: "fetch", unsafe: true },
      { of: "fn", to: "func", unsafe: true },
      { of: "fn", to: "2load", unsafe: true },
      { of: "fn", to: "read", unsafe: true },
      { of: "fn", to: "init", unsafe: true },
      { of: "fn", to: "loadAll", edits: ["fn", "u"] },
    ],
  },
  "static-and-mixin": {
    proof: "compiled",
    files: {
      "go.mod": GO_MOD,
      "main.go": `package main

type Logger struct{}

func (Logger) @[mix]Log() string  { return "log" }
func (Logger) @[st]Name() string { return "logger" }

type Repo struct{ Logger }

type Other struct{}

func (Other) @[decoy]Log() string { return "other" }

func main() {
	var r Repo
	println(r.@[u1]Log(), Repo.@[u2]Name(r), Logger.@[u3]Name(r.Logger), Other{}.@[u4]Log())
}
`,
    },
    uses: { u1: "mix", u2: "st", u3: "st", u4: "decoy" },
    refs: { mix: ["u1"], st: ["u2", "u3"] },
    renames: [
      { of: "mix", to: "Write", edits: ["mix", "u1"] },
      { of: "st", to: "Title", edits: ["st", "u2", "u3"] },
    ],
  },
  "gained-member": {
    proof: "compiled",
    files: {
      "go.mod": GO_MOD,
      "main.go": `package main

type Order struct{}

func (Order) @[fn]price() int { return 1 }

type Product struct{}

func (Product) @[other]amount() int { return 2 }

type Cart struct {
	Order
	Product
}

func main() {
	var cart Cart
	println(cart.@[u1]price(), cart.@[u2]amount())
}
`,
    },
    uses: { u1: "fn", u2: "other" },
    refs: { fn: ["u1"], other: ["u2"] },
    renames: [
      { of: "fn", to: "amount", unsafe: true },
      { of: "other", to: "price", unsafe: true },
      { of: "fn", to: "cost", edits: ["fn", "u1"] },
    ],
  },
  "split-body": {
    proof: "compiled",
    files: {
      "go.mod": GO_MOD,
      "price.go": `package main

func @[fn]price() int { return 1 }
`,
      "main.go": `package main

import "example.test/s/other"

func total() int { return @[u]price() + 1 }

func main() { println(total(), other.Total()) }
`,
      "other/other.go": `package other

func @[decoy]price() int { return 2 }

func Total() int { return @[u2]price() }
`,
    },
    uses: { u: "fn", u2: "decoy" },
    refs: { fn: ["u"], decoy: ["u2"] },
    renames: [{ of: "fn", to: "cost", edits: ["fn", "u"] }],
  },
  "implicit-name": {
    proof: "compiled",
    files: {
      "go.mod": GO_MOD,
      "main.go": `package main

func @[fn]load() int { return 1 }

func main() { println(@[u]load(), len("ab")) }
`,
    },
    uses: { u: "fn" },
    refs: { fn: ["u"] },
    renames: [
      { of: "fn", to: "len", unsafe: true },
      { of: "fn", to: "loadAll", edits: ["fn", "u"] },
    ],
  },
};
