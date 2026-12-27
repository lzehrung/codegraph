// Runs generated programs, each a package with `func Run() string` in a directory of its own, and prints as JSON what each
// one returns. A program that does not compile is left out. Only scripts/accuracy/combos uses it, in the sealed container.
package main

import (
	"fmt"
	"os"
	"os/exec"
	"strings"
)

const runner = `package main

import (
	"encoding/json"
	"os"
%s)

func safely(run func() string) (said string) {
	defer func() {
		if recover() != nil {
			said = "panic"
		}
	}()
	return run()
}

func main() {
	said := map[string]string{}
	for name, run := range map[string]func() string{
%s	} {
		said[name] = safely(run)
	}
	json.NewEncoder(os.Stdout).Encode(said)
}
`

func check(err error) {
	if err != nil {
		panic(err)
	}
}

func main() {
	output, _ := exec.Command("go", "build", "./programs/...").CombinedOutput()
	broken := map[string]bool{}
	for _, line := range strings.Split(string(output), "\n") {
		if name, found := strings.CutPrefix(line, "# example.test/combos/programs/"); found {
			broken[strings.Split(name, "/")[0]] = true
		}
	}
	entries, err := os.ReadDir("programs")
	check(err)
	var imports, runs strings.Builder
	for _, entry := range entries {
		if name := entry.Name(); !broken[name] {
			fmt.Fprintf(&imports, "\t%s \"example.test/combos/programs/%s\"\n", name, name)
			fmt.Fprintf(&runs, "\t\t%q: %s.Run,\n", name, name)
		}
	}
	check(os.Mkdir("all", 0o755))
	check(os.WriteFile("all/main.go", fmt.Appendf(nil, runner, imports.String(), runs.String()), 0o644))
	run := exec.Command("go", "run", "./all")
	run.Stdout, run.Stderr = os.Stdout, os.Stderr
	check(run.Run())
}
