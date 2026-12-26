import { it } from "vitest";
import { ask, rename, runJourney, type KnownFinding } from "./helpers/session-journey.js";

const workspace = (directory: string) => `go 1.22\n\nuse (\n  .\n  ./${directory}\n)\n`;
const vendor = "vendor/example.test/vendorpkg/source.go";
const main = `package main
import "example.test/dep"
import "example.test/vendorpkg"
func Entry() {
  dep.Assist()
  vendorpkg.VendorHelp()
  Platform()
}
`;

function edges(provider: string, variants: boolean): string[] {
  // Call sites start at the callee expression; goto and refs below point at the member token.
  return [
    `${provider}/helper.go::Assist @ main.go:5:3`,
    `${vendor}::VendorHelp @ main.go:6:3`,
    "platform_default.go::Platform @ main.go:7:3",
    ...(variants ? ["platform_feature.go::Platform @ main.go:7:3"] : []),
  ];
}

function entry(provider: string) {
  const definition = (name: string, file: string) => `function ${name} @ ${file}:3:6`;
  return [
    ask("goto", "main.go:5:7", definition("Assist", `${provider}/helper.go`)),
    ask("goto", "main.go:6:13", definition("VendorHelp", vendor)),
    ask("goto", "main.go:7:3", "function Platform @ platform_default.go:5:6"),
    ask("refs", `${provider}/helper.go:3:6`, "coverage:complete", `${provider}/helper.go:3:6`, "main.go:5:7"),
    rename("platform_default.go::Platform", "PlatformRenamed", "unsafe"),
    ask("callers", `${provider}/helper.go::Assist`, "main.go::Entry @ main.go:5:3"),
    ask("graph", "main.go::Entry", ...edges(provider, true)),
    ask("search", "Assist", "alt/helper.go:3:6", "dep/helper.go:3:6"),
    ask("impact", "WORKTREE"),
  ];
}

function goGaps(mode: "off" | "rust"): KnownFinding[] {
  const initial = "workspace and build variants";
  const retarget = "ignored workspace retarget";
  const reopen = "workspace reopen";
  const variants = mode === "rust";
  const findings: KnownFinding[] = [];
  if (!variants) {
    for (const [step, provider] of [
      [initial, "dep"],
      [retarget, "alt"],
      [reopen, "alt"],
    ]) {
      findings.push(
        {
          step,
          query: "graph main.go::Entry",
          got: edges(provider, false),
          because: "The detailed graph omits the non-default build variant.",
        },
        {
          step,
          query: "rename platform_default.go::Platform",
          got: [
            "main.go:7:3 -> PlatformRenamed",
            "platform_default.go:5:6 -> PlatformRenamed",
            "platform_feature.go:5:6 -> PlatformRenamed",
            "safe",
          ],
          because: "Previewing the rename of one build variant is not certified safe.",
        },
      );
    }
    for (const step of [retarget, reopen]) {
      findings.push({
        step,
        client: "cli",
        kind: "false-fresh",
        query: "callers alt/helper.go::Assist",
        got: [],
        because: "The cached detailed graph still uses the old workspace even after the index follows the new one.",
      });
    }
  }
  for (const client of ["library", "stdio"] as const) {
    const stale = {
      step: retarget,
      client,
      kind: "false-fresh",
      because: "The watched session did not see the ignore-listed go.work edit.",
    } as const;
    findings.push(
      { ...stale, query: "goto main.go:5:7", got: ["function Assist @ dep/helper.go:3:6"] },
      { ...stale, query: "callers alt/helper.go::Assist", got: [] },
      { ...stale, query: "refs alt/helper.go:3:6", got: ["coverage:complete", "alt/helper.go:3:6"] },
      { ...stale, query: "graph main.go::Entry", got: edges("dep", variants), want: edges("alt", variants) },
    );
    if (!variants)
      findings.push({ ...stale, kind: "meaning", query: "graph main.go::Entry", got: edges("dep", false) });
  }
  return findings;
}

it("Go: tags, workspace membership and a vendor package", async () => {
  await runJourney({
    files: {
      ".gitignore": "go.work\n",
      "go.work": workspace("dep"),
      "go.mod": "module example.test/app\n\ngo 1.22\n\nrequire example.test/vendorpkg v1.0.0\n",
      "main.go": main,
      "alt/go.mod": "module example.test/dep\n\ngo 1.22\n",
      "dep/go.mod": "module example.test/dep\n\ngo 1.22\n",
      "alt/helper.go": "package dep\n\nfunc Assist() {}\n",
      "dep/helper.go": "package dep\n\nfunc Assist() {}\n",
      "platform_default.go": "//go:build !feature\n\npackage main\n\nfunc Platform() {}\n",
      "platform_feature.go": "//go:build feature\n\npackage main\n\nfunc Platform() {}\n",
      "vendor/modules.txt":
        "## workspace\n# example.test/vendorpkg v1.0.0\n## explicit; go 1.22\nexample.test/vendorpkg\n",
      [vendor]: "package vendorpkg\n\nfunc VendorHelp() {}\n",
      "decoy/helper.go": "package decoy\n\nfunc Unused() {}\n",
    },
    families: { go: { files: 7 } },
    steps: [
      { name: "workspace and build variants", ask: entry("dep") },
      {
        name: "ignored workspace retarget",
        write: { "go.work": workspace("alt") },
        unreported: true,
        ask: entry("alt"),
      },
      { name: "workspace reopen", reopen: true, ask: entry("alt") },
    ],
    findings: goGaps,
  });
}, 80_000);
