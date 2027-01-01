package main

import (
	"fmt"
	"maps"
	"regexp"
	"slices"
	"strings"
	"unicode/utf16"

	"github.com/hashicorp/hcl/v2/hclsyntax"
)

type edit struct {
	Start  place  `json:"start"`
	End    place  `json:"end"`
	Before string `json:"before"`
	After  string `json:"after"`
}

type rename struct {
	At    place  `json:"at"`
	Name  string `json:"name"`
	Next  string `json:"next"`
	Edits []edit `json:"edits"`
}

type verdict struct {
	Verdict string `json:"verdict"`
	Why     string `json:"why,omitempty"`
}

// judgeRenames applies each group of renames and loads everything again. A group that fails is judged in halves.
func judgeRenames(p project) [][]verdict {
	base := newWorld(p)
	out := [][]verdict{}
	for _, group := range p.Renames {
		out = append(out, base.judge(group))
	}
	return out
}

// judge looks alone at a rename that does not edit all uses, so that the others keep their common load.
func (w *world) judge(group []rename) []verdict {
	out, whole, at := make([]verdict, len(group)), []rename{}, []int{}
	for i, each := range group {
		if len(each.Edits) == w.uses[each.At] {
			whole, at = append(whole, each), append(at, i)
		} else {
			out[i] = w.halves(group[i : i+1])[0]
		}
	}
	for i, each := range w.halves(whole) {
		out[at[i]] = each
	}
	return out
}

func (w *world) halves(group []rename) []verdict {
	if len(group) == 0 {
		return nil
	}
	why := w.broken(group)
	if why == "" {
		out := []verdict{}
		for range group {
			out = append(out, verdict{Verdict: "equivalent"})
		}
		return out
	}
	if len(group) == 1 {
		return []verdict{{"falseSafe", why}}
	}
	half := len(group) / 2
	return append(w.halves(group[:half]), w.halves(group[half:])...)
}

// broken says what else changes with some renames.
func (w *world) broken(group []rename) string {
	files, next, changes := maps.Clone(w.project.Files), map[string]string{}, map[spot]edit{}
	for _, each := range group {
		next[each.Next] = each.Name
		for _, e := range each.Edits {
			changes[w.spot(e.Start)] = e
		}
	}
	// The last edit of a file comes first, so that the places of the others stay.
	order := slices.SortedFunc(maps.Keys(changes), func(a, b spot) int { return b.byte - a.byte })
	for _, at := range order {
		file, e := w.files[at.file], changes[at]
		before, behind := files[file][:at.byte], files[file][at.byte:]
		if !strings.HasPrefix(behind, e.Before) {
			return fmt.Sprintf("the edit at %v does not fit the text", e.Start)
		}
		files[file] = before + e.After + strings.TrimPrefix(behind, e.Before)
	}
	p := w.project
	p.Files = files
	head := newWorld(p)
	words := regexp.MustCompile(`\b(` + strings.Join(keys(next), "|") + `)\b`)
	restore := func(text string) string {
		return words.ReplaceAllStringFunc(text, func(word string) string { return next[word] })
	}
	if why := difference(w.problems(), head.problems(), restore); why != "" {
		return "terraform validate: " + why
	}
	if why := difference(w.meanings(), head.meanings(), restore); why != "" {
		return "meaning: " + why
	}
	return ""
}

func difference(old, now []string, restore func(string) string) string {
	count := map[string]int{}
	for _, row := range old {
		count[row]++
	}
	for _, row := range now {
		if row = restore(row); count[row] == 0 {
			return row
		}
		count[row]--
	}
	for row, n := range count {
		if n > 0 {
			return "no longer " + row
		}
	}
	return ""
}

// Of all resources without a provider, Terraform names one with its provider, and another one each time. So only the kind
// of the error says something.
var byChance = regexp.MustCompile(`(?s)^(Provider configuration not present: ).*`)

func (w *world) problems() []string {
	out := []string{}
	for _, p := range w.diags {
		out = append(out, p.file+" "+byChance.ReplaceAllString(p.text, "$1"))
	}
	return out
}

// meanings is every word of the project, and the numbers of the words that it refers to.
func (w *world) meanings() []string {
	numbers, count := map[place]string{}, map[int]int{}
	for _, s := range w.out.Sites {
		numbers[s.At] = fmt.Sprintf("%s name %d", w.files[s.At[0]], count[s.At[0]])
		count[s.At[0]]++
	}
	out := []string{}
	for _, s := range w.out.Sites {
		targets := []string{}
		for _, at := range append(append([]place{}, s.Targets...), s.Alternates...) {
			targets = append(targets, numbers[at])
		}
		out = append(out, fmt.Sprintf("%s: %s %s %s %v", numbers[s.At], s.Name, s.Role, s.Reason, targets))
	}
	for file, tokens := range w.tokens {
		for i, token := range tokens {
			if token.Type != hclsyntax.TokenComment {
				out = append(out, fmt.Sprintf("%s word %d: %s", w.files[file], i, token.Bytes))
			}
		}
	}
	return out
}

func (w *world) spot(at place) spot {
	text := string(w.texts[at[0]])
	lines := strings.SplitAfterN(text, "\n", at[1])
	line := lines[len(lines)-1]
	units := utf16.Encode([]rune(line))[:at[2]-1]
	return spot{at[0], len(text) - len(line) + len(string(utf16.Decode(units)))}
}
