package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"go/types"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"unicode/utf8"
)

// All positions use physical source and 1-based UTF-16 columns, not //line directives
// or go/token's byte columns. The leading integer indexes the document's files.
type position [3]int

type site struct {
	At        position  `json:"p"`
	Name      string    `json:"n"`
	Role      string    `json:"r"`
	Target    *position `json:"t,omitempty"`
	Reason    string    `json:"x,omitempty"`
	Selection *selector `json:"s,omitempty"`
}

type selector struct {
	Kind     string      `json:"kind"`
	Index    []int       `json:"index"`
	Embedded []*position `json:"embedded"`
	Indirect bool        `json:"indirect"`
}

type implementation struct {
	Concrete  position     `json:"concrete"`
	Interface position     `json:"interface"`
	Mode      string       `json:"mode"`
	Methods   [][2]position `json:"methods"`
}

type problem struct {
	Files []int  `json:"files"`
	Stage string `json:"stage"`
}

type view struct {
	Files      []int            `json:"files"`
	Sites      []site           `json:"sites"`
	Imports    []position       `json:"imports"`
	Switches   [][2]position    `json:"switches"`
	Implements []implementation `json:"implements"`
	Problems   []problem        `json:"problems"`
}

type census struct {
	Version    int      `json:"version"`
	Go         string   `json:"go"`
	Platform   string   `json:"platform"`
	Tags       []string `json:"tags"`
	Files      []string `json:"files"`
	Production view     `json:"production"`
	Tests      *view    `json:"tests"`
}

// go list supplies file selection, import IDs and the separate test package variants.
// No -export or -compiled: even dependencies are read and type-checked from source.
type listed struct {
	Dir, ImportPath, Name, ForTest string
	GoFiles, InvalidGoFiles       []string
	Imports                       []string
	DepOnly                       bool
	ImportMap                     map[string]string
	Module                        *struct{ GoVersion string }
	Error                         *struct{ Err string }
	local                         bool
	started                       bool
	stage                         string
	pkg                           *types.Package
	info                          *types.Info
	syntax                        []*ast.File
}

type sourceFile struct {
	index int
	data  []byte
}

type loader struct {
	root  string
	fset  *token.FileSet
	pkgs  map[string]*listed
	files map[string]sourceFile
}

func (l *loader) relative(filename string) (string, bool) {
	name, err := filepath.Rel(l.root, filename)
	return filepath.ToSlash(name), err == nil && name != ".." && !strings.HasPrefix(name, "../")
}

func (l *loader) position(pos token.Pos) *position {
	if !pos.IsValid() {
		return nil
	}
	at := l.fset.PositionFor(pos, false)
	file, ok := l.files[at.Filename]
	if !ok {
		return nil
	}
	column := 1
	for text := file.data[at.Offset-at.Column+1 : at.Offset]; len(text) > 0; {
		r, size := utf8.DecodeRune(text)
		column++
		if r > 0xffff {
			column++
		}
		text = text[size:]
	}
	return &position{file.index, at.Line, column}
}

type sourceImporter struct {
	loader *loader
	from   *listed
}

func (i sourceImporter) Import(path string) (*types.Package, error) {
	if path == "unsafe" {
		return types.Unsafe, nil
	}
	id := i.from.ImportMap[path]
	if id == "" {
		id = path
	}
	dep := i.loader.pkgs[id]
	if dep == nil {
		return nil, fmt.Errorf("no go list entry for %s", id)
	}
	if pkg := i.loader.check(dep); pkg != nil {
		return pkg, nil
	}
	return nil, fmt.Errorf("could not type-check import %s", path)
}

func (l *loader) check(p *listed) *types.Package {
	if p.started {
		return p.pkg
	}
	p.started = true
	if p.Error != nil {
		p.stage = "list"
		return nil
	}
	var files []*ast.File
	for _, name := range p.GoFiles {
		filename := filepath.Join(p.Dir, name)
		var source interface{}
		if file, ok := l.files[filename]; ok {
			source = file.data
		}
		f, err := parser.ParseFile(l.fset, filename, source, parser.SkipObjectResolution|parser.ParseComments)
		if err != nil {
			p.stage = "parse"
			return nil
		}
		files = append(files, f)
	}
	if p.local {
		p.info = &types.Info{
			Defs: map[*ast.Ident]types.Object{}, Uses: map[*ast.Ident]types.Object{},
			Implicits: map[ast.Node]types.Object{}, Selections: map[*ast.SelectorExpr]*types.Selection{},
			Types: map[ast.Expr]types.TypeAndValue{}, Instances: map[*ast.Ident]types.Instance{},
		}
	}
	cfg := types.Config{
		Importer: sourceImporter{l, p}, IgnoreFuncBodies: !p.local,
		Sizes: types.SizesFor("gc", runtime.GOARCH),
	}
	if p.Module != nil && p.Module.GoVersion != "" {
		cfg.GoVersion = "go" + p.Module.GoVersion
	}
	pkg, err := cfg.Check(strings.SplitN(p.ImportPath, " [", 2)[0], l.fset, files, p.info)
	if err != nil {
		p.stage = "type"
		if p.local {
			fmt.Fprintln(os.Stderr, err)
		}
		return nil
	}
	p.pkg = pkg
	if p.local {
		p.syntax = files
	}
	return pkg
}

func (l *loader) answer(obj types.Object) (*position, string) {
	if obj == nil {
		return nil, "nonbinding"
	}
	if at := l.position(obj.Pos()); at != nil {
		return at, ""
	}
	_, builtin := obj.(*types.Builtin)
	if obj.Pkg() == nil || builtin {
		return nil, "builtin"
	}
	if field, ok := obj.(*types.Var); ok && field.IsField() {
		return nil, "external-field"
	}
	return nil, "external-package"
}

func (l *loader) selectPath(sel *types.Selection) *selector {
	index := sel.Index()
	result := &selector{
		[...]string{"field", "method-value", "method-expression"}[sel.Kind()],
		index, make([]*position, len(index)-1), sel.Indirect(),
	}
	receive := sel.Recv()
	for step, fieldIndex := range index[:len(index)-1] {
		if ptr, ok := types.Unalias(receive).(*types.Pointer); ok {
			receive = ptr.Elem()
		}
		field := receive.Underlying().(*types.Struct).Field(fieldIndex)
		result.Embedded[step] = l.position(field.Pos())
		receive = field.Type()
	}
	return result
}

// Map AST roles independently of the type checker's Uses map. In particular,
// an embedded type identifier is also a field declaration at the same token.
func (l *loader) collectFile(p *listed, f *ast.File, out *view) error {
	roles := map[*ast.Ident]string{f.Name: "package-clause"}
	selections := map[*ast.Ident]*selector{}
	ast.Inspect(f, func(n ast.Node) bool {
		switch n := n.(type) {
		case *ast.SelectorExpr:
			if sel := p.info.Selections[n]; sel != nil {
				roles[n.Sel] = "selector"
				selections[n.Sel] = l.selectPath(sel)
			} else {
				roles[n.Sel] = "qualified"
			}
		case *ast.CompositeLit:
			if _, ok := p.info.TypeOf(n).Underlying().(*types.Struct); ok {
				for _, elt := range n.Elts {
					if kv, ok := elt.(*ast.KeyValueExpr); ok {
						if id, ok := kv.Key.(*ast.Ident); ok {
							roles[id] = "key"
						}
					}
				}
			}
		case *ast.TypeSwitchStmt:
			if assign, ok := n.Assign.(*ast.AssignStmt); ok {
				if id, ok := assign.Lhs[0].(*ast.Ident); ok {
					roles[id] = "switch"
				}
			}
		case *ast.CaseClause:
			if obj := p.info.Implicits[n]; obj != nil {
				out.Switches = append(out.Switches, [2]position{*l.position(n.Pos()), *l.position(obj.Pos())})
			}
		case *ast.ImportSpec:
			if obj := p.info.Implicits[n]; obj != nil {
				out.Imports = append(out.Imports, *l.position(obj.Pos()))
			}
		}
		return true
	})
	var unclassified *ast.Ident
	ast.Inspect(f, func(n ast.Node) bool {
		id, ok := n.(*ast.Ident)
		if !ok {
			return true
		}
		s := site{At: *l.position(id.Pos()), Name: id.Name, Role: roles[id], Selection: selections[id]}
		def, use := p.info.Defs[id], p.info.Uses[id]
		switch {
		case id.Name == "_":
			s.Role, s.Reason = "blank", "blank"
		case id.Name == ".":
			s.Role, s.Reason = "dot-import", "nonbinding"
		case s.Role == "package-clause":
			s.Reason = "package-clause"
		case s.Role == "switch":
			s.Target = &s.At
		case def != nil && use != nil:
			s.Role = "embedded"
			s.Target, s.Reason = l.answer(use)
		case def != nil:
			s.Role, s.Target = "def", &s.At
			if _, label := def.(*types.Label); label {
				s.Role = "label-def"
			}
		case use != nil:
			if s.Role == "" {
				s.Role = "use"
				if _, label := use.(*types.Label); label {
					s.Role = "label-use"
				}
			}
			s.Target, s.Reason = l.answer(use)
		default:
			unclassified = id
		}
		out.Sites = append(out.Sites, s)
		return true
	})
	if unclassified != nil {
		return fmt.Errorf("unclassified identifier %q at %s", unclassified.Name, l.fset.Position(unclassified.Pos()))
	}
	return nil
}

// Link corresponding method declarations, not just types: a rename changing the
// spelling of one side alone can destroy a structural implementation.
func (l *loader) relations(pkgs []*listed) []implementation {
	type named struct {
		at    position
		typ   types.Type
		iface *types.Interface
	}
	var concretes, interfaces []named
	seen := map[types.Type]bool{}
	add := func(typ types.Type) {
		typ = types.Unalias(typ)
		if seen[typ] {
			return
		}
		if n, ok := typ.(*types.Named); ok {
			if n.TypeParams().Len() != 0 && n.TypeArgs().Len() == 0 {
				return
			}
			if at := l.position(n.Obj().Pos()); at != nil {
				seen[typ] = true
				if iface, ok := n.Underlying().(*types.Interface); ok {
					interfaces = append(interfaces, named{*at, typ, iface.Complete()})
				} else {
					concretes = append(concretes, named{*at, typ, nil})
				}
			}
		}
	}
	for _, p := range pkgs {
		for _, def := range p.info.Defs {
			if def, ok := def.(*types.TypeName); ok && !def.IsAlias() {
				add(def.Type())
			}
		}
		for _, instance := range p.info.Instances {
			add(instance.Type)
		}
	}
	result := []implementation{}
	for _, c := range concretes {
		ptr := types.NewPointer(c.typ)
		for _, i := range interfaces {
			value, pointer := types.Implements(c.typ, i.iface), types.Implements(ptr, i.iface)
			if !value && !pointer {
				continue
			}
			mode, recv := "pointer", types.Type(ptr)
			if value {
				mode, recv = "value", c.typ
				if pointer {
					mode = "both"
				}
			}
			row := implementation{c.at, i.at, mode, [][2]position{}}
			for index := range i.iface.NumMethods() {
				method := i.iface.Method(index)
				impl, _, _ := types.LookupFieldOrMethod(recv, false, method.Pkg(), method.Name())
				from, to := l.position(impl.Pos()), l.position(method.Pos())
				if from != nil && to != nil {
					row.Methods = append(row.Methods, [2]position{*from, *to})
				}
			}
			result = append(result, row)
		}
	}
	// Multiple instantiated types may project to the same declaration pair. Keep
	// exactly the distinct proven modes/methods, independent of map iteration.
	slices.SortFunc(result, func(a, b implementation) int {
		if c := comparePosition(a.Concrete, b.Concrete); c != 0 {
			return c
		}
		if c := comparePosition(a.Interface, b.Interface); c != 0 {
			return c
		}
		if c := strings.Compare(a.Mode, b.Mode); c != 0 {
			return c
		}
		return slices.CompareFunc(a.Methods, b.Methods, comparePair)
	})
	return slices.CompactFunc(result, func(a, b implementation) bool {
		return a.Concrete == b.Concrete && a.Interface == b.Interface && a.Mode == b.Mode && slices.Equal(a.Methods, b.Methods)
	})
}

func comparePosition(a, b position) int { return slices.Compare(a[:], b[:]) }

func comparePair(a, b [2]position) int {
	if c := comparePosition(a[0], b[0]); c != 0 {
		return c
	}
	return comparePosition(a[1], b[1])
}

func (l *loader) collect(pkgs []*listed) (view, error) {
	out := view{[]int{}, []site{}, []position{}, [][2]position{}, []implementation{}, []problem{}}
	var checked []*listed
	seen := map[int]bool{}
	for _, pkg := range pkgs {
		if l.check(pkg) == nil {
			files := []int{}
			for _, name := range append(slices.Clone(pkg.GoFiles), pkg.InvalidGoFiles...) {
				if file, ok := l.files[filepath.Join(pkg.Dir, name)]; ok {
					files = append(files, file.index)
				}
			}
			slices.Sort(files)
			out.Problems = append(out.Problems, problem{slices.Compact(files), pkg.stage})
			continue
		}
		checked = append(checked, pkg)
		for _, f := range pkg.syntax {
			index := (*l.position(f.Pos()))[0]
			if seen[index] {
				return out, fmt.Errorf("duplicate file in one configuration: %s", l.fset.Position(f.Pos()).Filename)
			}
			seen[index] = true
			out.Files = append(out.Files, index)
			if err := l.collectFile(pkg, f, &out); err != nil {
				return out, err
			}
		}
	}
	slices.Sort(out.Files)
	slices.SortFunc(out.Sites, func(a, b site) int { return comparePosition(a.At, b.At) })
	slices.SortFunc(out.Imports, comparePosition)
	slices.SortFunc(out.Switches, comparePair)
	out.Implements = l.relations(checked)
	return out, nil
}

func run(root string, tags []string) (census, error) {
	out := census{Version: 1, Go: runtime.Version(), Platform: runtime.GOOS + "/" + runtime.GOARCH, Tags: tags, Files: []string{}}
	cmd := exec.Command("go", "list", "-e", "-deps", "-test", "-json", "-tags="+strings.Join(tags, ","), "./...")
	cmd.Dir = root
	cmd.Stderr = os.Stderr
	data, err := cmd.Output()
	if err != nil {
		return out, err
	}
	l := loader{root, token.NewFileSet(), map[string]*listed{}, map[string]sourceFile{}}
	dec := json.NewDecoder(bytes.NewReader(data))
	paths := map[string]bool{}
	var regular, withTests []*listed
	overrides := map[string]bool{}
	for {
		var p listed
		if err := dec.Decode(&p); err != nil {
			if err == io.EOF {
				break
			}
			return out, err
		}
		l.pkgs[p.ImportPath] = &p
		_, p.local = l.relative(p.Dir)
		if !p.local || p.ForTest == "" && p.Name == "main" && strings.HasSuffix(p.ImportPath, ".test") {
			p.local = false
			continue
		}
		for _, name := range append(slices.Clone(p.GoFiles), p.InvalidGoFiles...) {
			if path, ok := l.relative(filepath.Join(p.Dir, name)); ok {
				paths[path] = true
			}
		}
		if p.ForTest == "" {
			regular = append(regular, &p)
		} else if slices.ContainsFunc(p.GoFiles, func(file string) bool { return strings.HasSuffix(file, "_test.go") }) {
			withTests = append(withTests, &p)
			if strings.HasPrefix(p.ImportPath, p.ForTest+" [") {
				overrides[p.ForTest] = true
			}
		}
	}
	for name := range paths {
		out.Files = append(out.Files, name)
	}
	slices.Sort(out.Files)
	for i, name := range out.Files {
		filename := filepath.Join(root, name)
		data, err := os.ReadFile(filename)
		if err != nil {
			return out, err
		}
		l.files[filename] = sourceFile{i, data}
	}
	// go list -test also reports dependencies that only the test program imports,
	// such as a package in testdata/. Do not move them into the production view.
	var production []*listed
	visited := map[string]bool{}
	var visit func(p *listed)
	visit = func(p *listed) {
		if p == nil || visited[p.ImportPath] {
			return
		}
		visited[p.ImportPath] = true
		if p.local {
			production = append(production, p)
		}
		for _, id := range p.Imports {
			visit(l.pkgs[id])
		}
	}
	for _, p := range regular {
		if !p.DepOnly {
			visit(p)
		}
	}
	sortPackages := func(pkgs []*listed) {
		slices.SortFunc(pkgs, func(a, b *listed) int { return strings.Compare(a.ImportPath, b.ImportPath) })
	}
	sortPackages(production)
	out.Production, err = l.collect(production)
	if err != nil {
		return out, err
	}
	if len(withTests) > 0 {
		for _, p := range regular {
			if !overrides[p.ImportPath] {
				withTests = append(withTests, p)
			}
		}
		sortPackages(withTests)
		tests, err := l.collect(withTests)
		if err != nil {
			return out, err
		}
		out.Tests = &tests
	}
	return out, nil
}

func main() {
	if len(os.Args) != 2 {
		fmt.Fprintln(os.Stderr, "expected one comma-separated tag list")
		os.Exit(1)
	}
	tags := []string{}
	if os.Args[1] != "" {
		tags = strings.Split(os.Args[1], ",")
	}
	root, err := os.Getwd()
	if err == nil {
		var output census
		output, err = run(root, tags)
		if err == nil {
			err = json.NewEncoder(os.Stdout).Encode(output)
		}
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
