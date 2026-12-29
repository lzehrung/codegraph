import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { git, REPO, requireRegularInput, textDigest, withTempTree } from "../shared/projects.mjs";

export const ANSWERS = path.join(REPO, "tests/accuracy/jvm/answers");
const CASES = "tests/accuracy/jvm/cases";
const EDGE = "tests/edge-corpus";
const SAMPLES = "tests/samples";
const LANGUAGES = ["java", "kotlin"];
const isSource = (file) => /\.(java|kt)$/.test(file);
const pins = [
  {
    id: "okio",
    url: "https://github.com/square/okio.git",
    license: "Apache-2.0",
    commit: "1926f022425ccd85ee558c558f0a5b7b24826a57",
    common: ["okio/src/commonMain/", "okio/src/zlibMain/", "okio/src/systemFileSystemMain/", "okio/src/nonJsMain/"],
    roots: [
      "okio/src/commonMain/",
      "okio/src/jvmMain/",
      "okio/src/zlibMain/",
      "okio/src/systemFileSystemMain/",
      "okio/src/nonJsMain/",
    ],
    optIns: ["kotlin.contracts.ExperimentalContracts", "kotlin.time.ExperimentalTime"],
  },
  {
    id: "commons-csv",
    url: "https://github.com/apache/commons-csv.git",
    license: "Apache-2.0",
    commit: "9b5eaf2acd645cd24d5a7cfa509cc3b87b76832b",
    roots: ["src/main/java/"],
  },
  {
    id: "spring-petclinic",
    url: "https://github.com/spring-projects/spring-petclinic.git",
    license: "Apache-2.0",
    commit: "3be767b4d6ebde5e331302c546d31a3e6884737c",
    roots: ["src/main/java/"],
  },
  {
    id: "ktor-samples",
    url: "https://github.com/ktorio/ktor-samples.git",
    license: "Apache-2.0",
    commit: "2725b11d1e6ebe773a5cce1d3cf385bad08289e8",
    roots: ["kweet/src/main/kotlin/"],
  },
  {
    id: "moshi",
    url: "https://github.com/square/moshi.git",
    license: "Apache-2.0",
    commit: "fda59acd68a0fc884c16f659fcaa899d67d3e7ec",
    roots: ["moshi/src/"],
    moduleName: "moshi",
    optIns: ["kotlin.contracts.ExperimentalContracts", "kotlin.ExperimentalStdlibApi"],
    dependencies: [
      "okio-jvm-3.17.0.jar",
      "jsr305-3.0.2.jar",
      "assertk-jvm-0.28.1.jar",
      "junit-4.13.2.jar",
      "hamcrest-core-1.3.jar",
      "truth-1.4.5.jar",
      "opentest4j-1.3.0.jar",
      "kotlin-reflect-2.3.21.jar",
      "guava-33.3.1-jre.jar",
      "failureaccess-1.0.2.jar",
    ],
    overlay: {
      fallback: "moshi/src/main/java/com/squareup/moshi/internal/RecordJsonAdapter.kt",
      active: "moshi/src/main/java16/com/squareup/moshi/internal/RecordJsonAdapter.kt",
    },
  },
];

const tracked = (dir) => git(REPO, "ls-files", "-z", "--", dir).split("\0").filter(isSource);

function fixture(id, dir, files = tracked(dir), group = "small") {
  return {
    id,
    dir,
    group,
    files: Object.fromEntries(
      files
        .map((file) => {
          const source = path.join(REPO, file);
          requireRegularInput(source);
          return [file.slice(dir.length + 1), fs.readFileSync(source, "utf8").replaceAll("\r\n", "\n")];
        })
        .sort(([a], [b]) => (a < b ? -1 : Number(a > b))),
    ),
  };
}

function grouped(dir, prefix) {
  const children = Map.groupBy(tracked(dir), (file) => file.slice(dir.length + 1).split("/")[0]);
  return [...children].map(([child, files]) => fixture(`${prefix}${child}`, `${dir}/${child}`, files));
}

function samples(language) {
  const dir = `${SAMPLES}/${language}`;
  const files = tracked(dir);
  return [
    fixture(
      `sample-${language}`,
      dir,
      files.filter((file) => !file.startsWith(`${dir}/.regressions/`)),
    ),
    fixture(
      `regressions-${language}`,
      `${dir}/.regressions`,
      files.filter((file) => file.startsWith(`${dir}/.regressions/`)),
    ),
  ];
}

function pinned(directory, pin) {
  const { id, commit, roots } = pin;
  const checkout = path.join(directory, id);
  const repository = fs.existsSync(checkout) ? checkout : `${checkout}.git`;
  if (git(repository, "rev-parse", "--verify", `${commit}^{commit}`) !== commit)
    throw new Error(`Missing pinned commit for ${id}`);
  const entries = git(repository, "ls-tree", "-rz", commit, "--", ...roots)
    .split("\0")
    .filter(Boolean);
  const selected = entries
    .map((entry) => {
      const split = entry.indexOf("\t");
      return [entry.slice(split + 1), ...entry.slice(0, split).split(" ")];
    })
    .filter(([file]) => isSource(file));
  if (!selected.length) throw new Error(`No JVM corpus files at the pin for ${id}`);
  for (const [file, mode, type] of selected) {
    if (type !== "blob" || !["100644", "100755"].includes(mode)) throw new Error(`Non-regular corpus source ${file}`);
  }
  const blobIds = selected.map(([, , , sha]) => sha);
  const blobs = execFileSync("git", ["-C", repository, "cat-file", "--batch"], {
    input: `${blobIds.join("\n")}\n`,
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
  });
  let cursor = 0;
  const files = Object.fromEntries(
    selected.map(([file, , , sha]) => {
      const end = blobs.indexOf(10, cursor);
      const header = blobs.subarray(cursor, end).toString("ascii");
      const size = Number(header.split(" ").at(-1));
      if (
        end < 0 ||
        !header.startsWith(`${sha} blob `) ||
        !Number.isSafeInteger(size) ||
        blobs[end + 1 + size] !== 10
      ) {
        throw new Error(`Invalid source blob for ${file}`);
      }
      cursor = end + size + 2;
      return [file, blobs.toString("utf8", end + 1, cursor - 1).replaceAll("\r\n", "\n")];
    }),
  );
  return { ...pin, files, group: id };
}

export function projects(directory, only) {
  const matrix = `${SAMPLES}/graph-navigation-parity`;
  const parity = [...Map.groupBy(tracked(matrix), (file) => file.slice(matrix.length + 1).split("/")[0])];
  const small = [
    ...LANGUAGES.flatMap((language) => [...samples(language), ...grouped(`${EDGE}/${language}`, `${language}-`)]),
    ...parity.flatMap(([child, files]) => {
      // In the shared samples the languages are counterpart programs, not one module.
      return LANGUAGES.flatMap((language) => {
        const selected = files.filter((file) => file.endsWith(language === "java" ? ".java" : ".kt"));
        return selected.length ? [fixture(`sample-${language}-${child}`, `${matrix}/${child}`, selected)] : [];
      });
    }),
    fixture("interop", `${CASES}/interop`),
    fixture("missing-packages", `${CASES}/missing-packages`),
    fixture("applications", `${CASES}/applications`, undefined, "applications"),
  ];
  const selected = small.filter(({ id, group }) => !only || only === id || only === group);
  const external = pins.filter(({ id }) => !only || only === id).map((pin) => pinned(directory, pin));
  return [...selected, ...external].sort((a, b) => (a.id < b.id ? -1 : Number(a.id > b.id)));
}
export const inputSha = ({ files, common, optIns, dependencies, overlay, moduleName }) =>
  textDigest(
    JSON.stringify([
      Object.entries(files).sort(),
      common,
      optIns,
      ...(dependencies || overlay || moduleName ? [dependencies, overlay, moduleName] : []),
    ]),
  );

export function withSource(project, callback) {
  return withTempTree(async (root) => {
    for (const [file, text] of Object.entries(project.files)) {
      const target = path.join(root, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, text);
    }
    return callback(root);
  });
}
