// The judge of Terraform's names. It is built inside the source of Terraform, because only that may use its packages.
// Terraform reads each folder, says what a reference refers to, and checks the whole with stand-ins for the providers.
package main

import (
	"cmp"
	"crypto/sha256"
	"embed"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"os"
	"path"
	"regexp"
	"slices"
	"sort"
	"strings"
	"unicode/utf16"

	"github.com/hashicorp/hcl/v2"
	"github.com/hashicorp/hcl/v2/hclsyntax"
	"github.com/hashicorp/terraform/internal/configs"
	"github.com/hashicorp/terraform/version"
)

//go:embed *.go
var sources embed.FS

type project struct {
	ID      string            `json:"id"`
	Files   map[string]string `json:"files"`
	Support map[string]string `json:"support"`
	// VarFiles says for `.tfvars` files outside of a module whose variables they set, as the command line would.
	VarFiles map[string]string `json:"varFiles"`
	Renames  [][]rename        `json:"renames"`
}

// place is a file, a line and a column in UTF-16 units, from 1.
type place = [3]int

// spot is the same as a byte offset.
type spot struct{ file, byte int }

type site struct {
	At         place   `json:"at"`
	Name       string  `json:"name"`
	Role       string  `json:"role"`
	Targets    []place `json:"targets"`
	Alternates []place `json:"alternates"`
	Reason     string  `json:"reason,omitempty"`
	Unknown    bool    `json:"unknown,omitempty"`
	Declares   bool    `json:"declares,omitempty"`
	// A tool may as well say nothing, as for `each`, which nobody has declared by name.
	RefusalOk bool `json:"refusalOk,omitempty"`
}

type declaration struct {
	At       place   `json:"at"`
	Optional []place `json:"optional,omitempty"`
	Dropped  []place `json:"dropped,omitempty"`
	Rename   string  `json:"rename,omitempty"`
}

type answers struct {
	Files         []string      `json:"files"`
	Sites         []*site       `json:"sites"`
	Declarations  []declaration `json:"declarations"`
	Relations     [][]any       `json:"relations"`
	Disagreements [][]any       `json:"disagreements"`
	Errors        [][]any       `json:"errors"`
}

type decl struct {
	step
	kind, key  string
	isOverride bool
	source     string // of a module call: the folder, "" for a module from elsewhere, "?" if nobody knows
	block      *hclsyntax.Block
	hasKeys    bool   // of a module call: each instance has a key, which comes before the output
	isFixed    bool   // Another name cannot take its place.
	mod        *module
}

type module struct {
	dir    string
	config *configs.Module
	decls  map[string][]*decl
}

type world struct {
	project project
	files   []string
	index   map[string]int
	texts   [][]byte
	bodies  []*hclsyntax.Body
	tokens  []hclsyntax.Tokens
	parser  *configs.Parser
	modules map[string]*module
	sites   map[spot]*site
	names   map[spot]*decl
	reads   map[string]bool // The outputs that are read, by folder, call and name.
	diags   []problem
	uses    map[place]int // How often a declaration is named, itself among them.
	out     answers
}

func isConfig(file string) bool { return strings.HasSuffix(file, ".tf") }

func newWorld(p project) *world {
	w := &world{project: p, index: map[string]int{}, modules: map[string]*module{},
		sites: map[spot]*site{}, names: map[spot]*decl{}, reads: map[string]bool{},
		uses: map[place]int{}}
	w.out = answers{Relations: [][]any{}, Disagreements: [][]any{}, Errors: [][]any{}}
	for file := range p.Files {
		w.files = append(w.files, file)
	}
	sort.Strings(w.files)
	// Terraform reads files by their path from here, also those that `templatefile` names.
	root, err := os.MkdirTemp("", "tree")
	must(err)
	defer os.RemoveAll(root)
	must(os.Chdir(root))
	for file, text := range p.Support {
		write(file, text)
	}
	for i, file := range w.files {
		text := []byte(p.Files[file])
		w.index[file] = i
		w.texts = append(w.texts, text)
		write(file, p.Files[file])
		body, tokens := &hclsyntax.Body{}, hclsyntax.Tokens(nil)
		if isConfig(file) || strings.HasSuffix(file, ".tfvars") {
			parsed, diags := hclsyntax.ParseConfig(text, file, hcl.InitialPos)
			body = parsed.Body.(*hclsyntax.Body)
			tokens, _ = hclsyntax.LexConfig(text, file, hcl.InitialPos)
			if !isConfig(file) {
				w.report(diags)
			}
		}
		w.bodies, w.tokens = append(w.bodies, body), append(w.tokens, tokens)
	}
	w.parser = configs.NewParser(nil)
	for i, file := range w.files {
		if dir := path.Dir(file); isConfig(file) {
			mod := w.modules[dir]
			if mod == nil {
				mod = &module{dir: dir, decls: map[string][]*decl{}}
				w.modules[dir] = mod
			}
			w.declare(mod, i)
		}
	}
	for _, mod := range w.modules {
		config, diags := w.parser.LoadConfigDir(mod.dir)
		mod.config = config
		w.report(diags)
		for name, call := range config.ModuleCalls {
			for _, d := range mod.find("module." + name) {
				d.source, d.hasKeys = source(mod, call.SourceExpr), call.ForEach != nil
			}
		}
		w.implyProviders(mod)
		w.compareDeclarations(mod)
	}
	for i := range w.files {
		w.readFile(i)
	}
	w.validate()
	w.finish()
	return w
}

func must(err error) {
	if err != nil {
		panic(err)
	}
}

func write(file, text string) {
	must(os.MkdirAll(path.Dir(file), 0o700))
	must(os.WriteFile(file, []byte(text), 0o600))
}

func (w *world) place(at spot) place {
	text := string(w.texts[at.file][:at.byte])
	line := text[strings.LastIndexByte(text, '\n')+1:]
	return place{at.file, strings.Count(text, "\n") + 1, len(utf16.Encode([]rune(line))) + 1}
}

func (w *world) places(decls []*decl) []place {
	out := []place{}
	for _, d := range decls {
		out = append(out, w.place(d.at))
	}
	return out
}

func (w *world) put(s step, role string) *site {
	out := &site{At: w.place(s.at), Name: s.name, Role: role, Targets: []place{}, Alternates: []place{}}
	w.sites[s.at] = out
	return out
}

// find is nil for a module that is not in the project.
func (m *module) find(key string) []*decl {
	if m == nil {
		return nil
	}
	return m.decls[key]
}

// use says that the name at a spot means the declaration with a key. A file for overrides can have another one.
// Without a declaration, the reason says why.
func (w *world) use(name step, role string, decls []*decl, reason string) *site {
	s := w.put(name, role)
	decls = slices.Clone(decls)
	sort.SliceStable(decls, func(i, j int) bool { return !decls[i].isOverride && decls[j].isOverride })
	switch {
	case len(decls) == 0:
		s.Reason, s.Unknown = reason, undecided[reason]
	case len(decls) > 1 && !decls[1].isOverride:
		s.Reason, s.Unknown = "declared more than once", true
	default:
		s.Targets, s.Alternates = w.places(decls[:1]), w.places(decls[1:])
	}
	return s
}

func (w *world) add(mod *module, d *decl) *decl {
	d.isOverride, d.mod = isOverride(w.files[d.at.file]), mod
	if mod != nil {
		mod.decls[d.key] = append(mod.decls[d.key], d)
	}
	w.names[d.at] = d
	s := w.put(d.step, "decl")
	s.Reason, s.Declares, s.Targets = d.kind, true, []place{s.At}
	return d
}

func isOverride(file string) bool {
	base := path.Base(file)
	return base == "override.tf" || strings.HasSuffix(base, "_override.tf")
}

// report keeps what Terraform refuses.
func (w *world) report(diags hcl.Diagnostics) {
	for _, d := range diags {
		if d.Severity == hcl.DiagError {
			w.diags = append(w.diags, newProblem(d.Summary, d.Detail, d.Subject))
		}
	}
}

type problem struct {
	file       string
	start, end int
	line       int
	text       string
	summary    string
}

func newProblem(summary, detail string, at *hcl.Range) problem {
	p := problem{summary: summary, text: summary + ": " + strings.Join(strings.Fields(detail), " ")}
	if at != nil {
		p.file, p.start, p.end, p.line = at.Filename, at.Start.Byte, at.End.Byte, at.Start.Line
	}
	return p
}

func (w *world) disagree(at spot, name, why string) {
	w.out.Disagreements = append(w.out.Disagreements, []any{w.place(at), name, why})
}

// finish turns what was found into the form of the shared scorer.
func (w *world) finish() {
	w.out.Files = w.files
	order, implicit := []spot{}, map[place][]place{}
	for at := range w.sites {
		order = append(order, at)
	}
	slices.SortFunc(order, func(a, b spot) int { return cmp.Or(a.file-b.file, a.byte-b.byte) })
	for _, at := range order {
		// `self` is a use of a resource that does not spell its name.
		if s := w.sites[at]; s.Role == "self" && len(s.Targets) > 0 {
			implicit[s.Targets[0]] = append(implicit[s.Targets[0]], s.At)
		}
	}
	for _, at := range order {
		s, d := w.sites[at], w.names[at]
		w.out.Sites = append(w.out.Sites, s)
		for _, target := range append(s.Alternates, s.Targets...) {
			w.uses[target]++
		}
		if d == nil {
			continue
		}
		record := declaration{At: s.At, Dropped: implicit[s.At]}
		if d.isFixed {
			record.Rename = "external"
		}
		if d.mod != nil {
			for _, other := range d.mod.decls[d.key] {
				if other != d {
					s.Alternates = append(s.Alternates, w.place(other.at))
				}
			}
		}
		record.Optional = s.Alternates
		w.out.Declarations = append(w.out.Declarations, record)
	}
	rows := map[string][]any{}
	for _, p := range w.diags {
		file, isKnown := w.index[p.file]
		if !isKnown {
			file = -1
		}
		rows[fmt.Sprintf("%5d %7d %s", file, p.line, p.text)] = []any{file, p.line, 1, p.text}
	}
	for _, key := range keys(rows) {
		w.out.Errors = append(w.out.Errors, rows[key])
	}
	slices.SortFunc(w.out.Disagreements, func(a, b []any) int { return strings.Compare(fmt.Sprint(a), fmt.Sprint(b)) })
}

// variableModule is the module whose variables a `.tfvars` file sets, or nil.
func (w *world) variableModule(file string) *module {
	for pattern, dir := range w.project.VarFiles {
		if re := regexp.MustCompile(pattern); re.MatchString(file) {
			return w.modules[re.ReplaceAllString(file, dir)]
		}
	}
	return w.modules[path.Dir(file)]
}

func main() {
	log.SetOutput(io.Discard)
	sum := sha256.New()
	entries, _ := sources.ReadDir(".")
	for _, entry := range entries {
		text, _ := sources.ReadFile(entry.Name())
		sum.Write(text)
	}
	tools := map[string]string{"terraform": "Terraform " + version.Version, "source": fmt.Sprintf("%x", sum.Sum(nil))}
	var request struct {
		Action   string    `json:"action"`
		Projects []project `json:"projects"`
	}
	text, err := os.ReadFile("request.json")
	must(err)
	must(json.Unmarshal(text, &request))
	result := []any{}
	for _, p := range request.Projects {
		if request.Action == "rename" {
			result = append(result, judgeRenames(p))
		} else {
			result = append(result, newWorld(p).out)
		}
	}
	encoder := json.NewEncoder(os.Stdout)
	encoder.SetEscapeHTML(false)
	must(encoder.Encode(map[string]any{"tools": tools, "result": result}))
}
