# Language coverage parity matrix

Parity means each listed language gives correct results for ordinary code, from syntax and facts proven in source; codegraph is not a compiler.
For rare forms, or anything needing expression type inference, overload ranking beyond arity, generic constraint solving, or build-system membership, it returns `not_found` or `partial` coverage instead of guessing.
This is the [Semantic Accuracy Bar](../AGENTS.md#semantic-accuracy-bar): a miss is acceptable, a confident wrong answer is not.

Status key: Yes = supported and covered; Partial = supported with intentional limitations; No = not supported for that capability.

| Language         | Dependency graph | Symbol extraction | Go-to-definition | Find references | Chunking | SFC integration | PR impact mapping | Call compatibility | Native addon | Native parity tests |
| ---------------- | ---------------- | ----------------- | ---------------- | --------------- | -------- | --------------- | ----------------- | ------------------ | ------------ | ------------------- |
| TypeScript       | Yes              | Yes               | Yes              | Yes             | Yes      | No              | Yes               | Yes                | Yes          | Yes                 |
| TSX              | Yes              | Yes               | Yes              | Yes             | Yes      | No              | Yes               | Yes                | Yes          | Yes                 |
| JavaScript       | Yes              | Yes               | Yes              | Yes             | Yes      | No              | Yes               | Yes                | Yes          | Yes                 |
| Python           | Yes              | Yes               | Yes              | Yes             | Yes      | No              | Yes               | Yes                | Yes          | Yes                 |
| PHP              | Yes              | Yes               | Yes              | Yes             | Yes      | No              | Yes               | Yes                | Yes          | Yes                 |
| Go               | Yes              | Yes               | Yes              | Yes             | Yes      | No              | Yes               | Yes                | Yes          | Yes                 |
| Java             | Yes              | Yes               | Yes              | Yes             | Yes      | No              | Yes               | Yes                | Yes          | Yes                 |
| C                | Yes              | Yes               | Yes              | Yes             | Yes      | No              | Yes               | Yes                | Yes          | Yes                 |
| C++              | Yes              | Yes               | Yes              | Yes             | Yes      | No              | Yes               | Yes                | Yes          | Yes                 |
| C#               | Yes              | Yes               | Yes              | Yes             | Yes      | No              | Yes               | Yes                | Yes          | Yes                 |
| Kotlin           | Yes              | Yes               | Yes              | Yes             | Yes      | No              | Yes               | Yes                | Yes          | Yes                 |
| Ruby             | Yes              | Yes               | Yes              | Yes             | Yes      | No              | Yes               | Yes                | Yes          | Yes                 |
| Rust             | Yes              | Yes               | Yes              | Yes             | Yes      | No              | Yes               | Yes                | Yes          | Yes                 |
| Swift            | Yes              | Yes               | Yes              | Yes             | Yes      | No              | Yes               | Yes                | Yes          | Yes                 |
| Zig              | Yes              | Yes               | Yes              | Yes             | Yes      | No              | Yes               | Yes                | Yes          | Yes                 |
| HTML             | Yes              | No                | No               | No              | Yes      | No              | Yes               | No                 | Yes          | Yes                 |
| Astro            | Yes              | No                | No               | No              | No       | No              | Yes               | No                 | No           | No                  |
| Handlebars       | Yes              | No                | No               | No              | No       | No              | Yes               | No                 | No           | No                  |
| CSS              | Yes              | No                | No               | No              | Yes      | No              | Yes               | No                 | Yes          | Yes                 |
| SCSS             | Yes              | Yes               | Yes              | Yes             | Yes      | No              | Yes               | No                 | Yes          | Yes                 |
| Less             | Yes              | No                | No               | No              | Yes      | No              | Yes               | No                 | Yes          | Yes                 |
| Markdown         | Yes              | No                | No               | No              | No       | No              | Yes               | No                 | No           | No                  |
| MDX              | Yes              | No                | No               | No              | No       | No              | Yes               | No                 | No           | No                  |
| reStructuredText | Yes              | No                | No               | No              | No       | No              | Yes               | No                 | No           | No                  |
| AsciiDoc         | Yes              | No                | No               | No              | No       | No              | Yes               | No                 | No           | No                  |
| Vue              | Yes              | No                | No               | No              | Yes      | Yes             | Yes               | No                 | Partial      | Yes                 |
| Svelte           | Yes              | No                | No               | No              | Yes      | Yes             | Yes               | No                 | Partial      | Yes                 |
| SQL              | Yes              | Yes               | Yes              | Yes             | Yes      | No              | Yes               | No                 | Yes          | Yes                 |
| Terraform        | Yes              | Yes               | Yes              | Yes             | Yes      | No              | Yes               | No                 | Yes          | Yes                 |

The matrix states supported capability classes, not measured accuracy.
See the generated [fixture test matrix](./benchmarks/fixture-snapshot.md) for per-language test status and the [call-form coverage matrix](./coverage/call-forms.md) for go-to-definition, references, and call-graph agreement per call form.

- Source languages are the 15 rows from TypeScript through Zig.
- Native parity tests cover extraction and end-to-end semantics for source languages, SQL, and Terraform.
- HTML, CSS, Less, Vue, and Svelte get graph and specifier parity; SCSS adds symbols, same-file navigation, and references.
- Intentional `not_found` results: navigation in HTML, CSS, Less, Vue, Svelte, and document formats.

## All languages

### Parsing and formats

- The native addon is required ([Installation](./installation.md#requirements)).
- Native size-limit skips (`sourceTooLarge`) and query failures (`queryFailure`) follow [native runtime](./cli.md#native-runtime); an empty result is final.
- When a syntax tree exceeds the native node limit (250000) or depth limit (512), go-to-definition returns `not_found` with the limit and does not project that content again. Find-references reports `parser_degraded` when an unprojectable file is a candidate or included in a receiver scan.
- Same-language files, and JavaScript, TypeScript, TSX, Vue, and Svelte files across that family, are added as candidates when their Bloom filters cannot rule out the name, an equivalent spelling, or an exported name; missing filters and unprobeable spellings remain candidates.
- In the project-index dependency graph, an unprojectable JavaScript or TypeScript script contributes no syntax-derived import edges. Vue and Svelte embedded styles and templates are still collected independently; opt-in dynamic import heuristics may add script edges.
- Standalone `collectGraph` and the default `codegraph graph` can still report script imports from a file past the projection limit that a project-index graph omits.
- For exported JavaScript-family definitions, files containing `import`, `require`, or `export` tokens are also candidates because an unparsed import or re-export may use another name. Tree-based go-to-definition still throws for other native parse failures and files over the native byte limit.
- After a stat change, a query checks the source once: unchanged content retains the recorded failure, while changed content requires a rebuild. Rebuilding after a size or mtime change recomputes the failure; use `--cache-strict` to detect same-size edits whose mtime was restored. The limits are unchanged.

### Chunking

- `chunkFile()` and `codegraph chunk` partition the file: every byte belongs to exactly one chunk. They cut a chunk for each declaration the language's chunk query captures, with its `export`, decorators or attributes, and the comments that start their own line directly before it. A comment set apart by a blank line is not part of the declaration; consecutive comments outside every declaration form one `comment` chunk, and a comment or code that starts on the line where a chunk ends joins that chunk.
- A declaration over the budget with declarations inside it splits into its head (its start up to its first member) and its members, one level deeper, so no two chunks overlap or cross. The text on its last line after its last member (`}`, `end`) joins the chunk before it, and other code after its last member is a `misc` chunk; only a declaration without members, or an oversized head or gap, is split at line boundaries. `layout: "nested"` (library only) adds each declaration inside a whole chunk as an overlapping chunk.
- Limits of the split: code before the first member (fields, other statements) stays in the head. Python blocks have no closing token, so a statement on the last line of a split class, after its last method, joins that method's chunk. Whitespace between two chunks with no line break joins the chunk after it, and a declaration with no head text before its first member is split at line boundaries instead of at its members.
- With a small `maxChars`, whitespace that fits in neither neighboring chunk can still become a chunk of its own.
- TypeScript, TSX, and JavaScript:
  - Variables are chunks only at module scope, at the top level or directly under `export`. A local variable, a nested object literal, an anonymous callback, and a TSX element get no chunk; the enclosing declaration or a `misc` chunk holds them, and the comments inside a callback stay in the enclosing chunk.
  - An exported plain constant is a `module_var` chunk. A statement that binds several names gets no chunk: it stays in a `misc` chunk, and a comment inside it is a `comment` chunk.
  - An anonymous default export of a function or arrow is a chunk of the whole statement.
  - A class field or object key with a function value is a named chunk, including a concise arrow under an object key.
- Blank lines join a neighbouring chunk in every language, so no chunk holds only blank lines (except the small `maxChars` case above).
- Duplicate detection keeps its earlier chunking and does not follow the rules above. One very long minified line can take tens of seconds (a 1 MB single-line function took 26 s) and the earlier memory use, while `chunkFile()` handles it in under a second.
- Python: only module-level assignments are chunks. An assignment in a class or function stays in that declaration's chunk. A decorated function or class is one chunk with its decorators.
- Swift and Kotlin: only top-level and type-member properties are chunks. A local `let`, `val`, or `var` stays in its function's chunk.
- Rust: `trait` items and `impl` blocks for plain, generic, and scoped types are named chunks. An impl for another type form (`impl Trait for &T`) is an unnamed `impl` chunk.
- C#: constructors and properties are chunks. Ruby: setter (`def amount=(value)`) and operator (`def ==(other)`) methods are named chunks. Zig: a container is a chunk only when bound to a name (`const Point = struct { ... };`); other container expressions are part of the enclosing chunk.
- A file with syntax errors still chunks, but chunks near the errors can be missing or mislabeled; every chunk reports `fallback.kind` `parse-error`. A file whose chunk query cannot run is chunked as text with `query-failure`.
- Markdown, MDX, Astro, Handlebars, reStructuredText, and AsciiDoc have no chunking grammar. They chunk as lines of text, not by heading or block, and report `fallback.kind` `no-grammar`.

### Symbols and exports

- `exports` is module scope: names inside a function, lambda, or closure, and a local type's members, are never importable.
- Type members export only where the language's exports query captures them: PHP omits methods, Zig a container's member functions.
- A visibility-hidden declaration stays file-local and never binds through another file's import; languages without visibility rules export every top-level declaration.
- Hidden from other files: Java `private`; Kotlin `private`/`internal`; Swift `private`/`fileprivate`; C# `private`, and `internal` at namespace or file scope; Rust items without `pub`, and `pub(self)`.
- Unused-export detection is not available.
- `getUndocumentedApiSurface` and `apisurface --undocumented` check docstrings only for TypeScript, TSX, JavaScript, Go, Java, C#, Kotlin, Rust, Zig, and SCSS.
- Unchecked: Python (no triple-quoted docstrings), PHP, C, C++, Ruby, Swift, SQL, Terraform, skipped files; they appear in partial `coverage.uncheckedFiles`.
- A docstring is the run of comments directly above a declaration, except a comment that starts on the line where the previous code ends and stops before the declaration's own line: that comment belongs to the previous code (`a(); // about a`). A doc comment that runs up to its declaration on one line (`{ /** doc */ m() {} }`) still documents it.
- One collector applies this to TypeScript, TSX, and JavaScript (including TypeScript in Vue and Svelte), Java, C#, Kotlin, Rust, Go, Ruby, Zig, Python, C, C++, PHP, SCSS, and Terraform.

### Navigation and references

#### Lookup

- C# and Java: a same-signature override hides ancestors before arity is checked; the graph adds no edge to them.
- Unqualified names in a type body reach its own members only in Java, C#, Kotlin, Swift, Ruby, and C++.
- Generic alias targets (`using X = N.Box<int>`, `typealias X = Y<Int>`, `type X = Y<string>`) give `not_found` for member navigation; C# also fails on the alias name.
- Type-qualified calls such as `Util.Two(1, 2)` pick a static overload by argument count in Java and C#; a method group or an ambiguous count stays unresolved.
- `refs` reports named and default import tokens, not namespace or side-effect imports.
- A use before a later declaration in the same scope is a reference only where the language makes it visible: functions, classes, methods, Python function-local assignment, JavaScript `let`/`const`.

#### Receivers

- Receiver navigation (`obj.method()`) works in every source language except C; the others are `limitedLanguages` in `diagnostics.memberResolutionCoverage` and may miss receiver-only consumers in impact.
- `super`, `base`, `parent` walk class ancestors breadth-first and return only a unique shallowest match; interfaces beside the superclass are skipped.
- TypeScript, TSX, Java, C#, and Kotlin follow explicitly typed field chains (`this.middle.repo.find()`); unannotated or ambiguous hops stay unresolved.
- TypeScript, TSX, and JavaScript `#private` names bind to the innermost enclosing class that declares them, including fields, methods, accessors, static members, and `#name in object`. `findReferences` includes paired accessor declarations and their uses; as for public accessor pairs, `goToDefinition` leaves their uses unresolved instead of choosing a getter or setter. Detailed call edges include private methods and function-valued fields.
- TypeScript, TSX, and JavaScript member calls through a `typeof import()` binding (`lib.run()` after `let lib: typeof import("./lib.js")`) resolve in `goToDefinition` and `findReferences`. The detailed graph records a `calls` edge to another file's function, but not to its function-valued constant (`export const run = () => 1`), because only that file's own pass proves the constant holds a function.
- Kotlin and Java package-qualified types, nested classifiers, and Kotlin qualified constructors resolve through their proven owners rather than a same-named bare import. Value bindings do not hide package-qualified types or Java constructor types; Kotlin expression receivers still take precedence. Unproven qualified names remain unresolved with partial reference coverage; C# qualified type uses also exclude a same-named bare import.
- Kotlin detailed graphs retain imported extension-function alias uses on value receivers; a qualified constructor does not create a use of a same-named bare import.
- A member call on a local, parameter, field, or `this`/`self` never uses a free function, except in Kotlin and Go.
- Ruby `object.name`/`self.name` and C member selectors (`value.name`, `pointer->name`) and designated-initializer field names (`.name = name`) do not read same-named local variables, parameters, or free functions. C member declarations retain their own field uses. Receivers and initializer expressions still read their bindings. Ruby parameters and C pointer-declarator parameters remain unindexed rename targets.
- Rust qualified item-name segments (`super::shared()`, `self::f()`, `crate::LIMIT`, `inner::K`, `Self::CONST`) retain function, const, and static item bindings; variable-like bindings stay excluded. Value bindings cannot act as Rust namespace qualifiers, including intermediate segments in longer paths.
- Swift argument labels (`Foo(value: value)`, `f(title: title)`, including quoted labels) are not local uses in `goToDefinition`, `findReferences`, or `previewRename`; the expressions after the colon still are.
- Swift tuple-expression, tuple-type, tuple-pattern, and enum-payload labels are not local uses in `goToDefinition`, `findReferences`, or `previewRename`. This covers `let pair = (title: title, name: name)` (every label after the first), `switch`, `if case`, `guard case`, `while case`, `for case`, and tuple `if let`/`guard let`/`while let` conditions.
- Expressions and nested patterns after those colons keep their ordinary binding behavior; unsupported Swift pattern bindings remain unmodeled.

#### Same-package peers

- Bare names reach same-unit peers: same directory and package (Go, Java, Kotlin), compatible namespaces (C#), same directory (Swift).
- C# partial types and Swift extensions share members only with a matching full owner identity.
- Swift [extensions](https://docs.swift.org/swift-book/documentation/the-swift-programming-language/extensions/) name an existing type, so a header resolves in the type namespace only: `goToDefinition` opens its indexed declaration, `findReferences` includes the header, and the detailed graph adds a `uses` edge from the extension to its nominal type. A same-named function or variable never binds a header, and an unindexed type such as Foundation `URL` returns `not_found`.
- In `extension Outer.Inner`, `Outer` resolves as a type use while the nested suffix returns `not_found` and leaves the nested type's references `partial` (`strategy_unavailable`) instead of guessing a bare suffix. Inside an extension of a type the project does not declare, that type's name stays unresolved rather than naming the extension header.
- A conformance, an inheritance clause, or an annotation that names a type with extensions resolves to the type itself, also for a `private` or `fileprivate` type in its own file, and stays unresolved in another file. An unconditional protocol conformance belongs to the nominal type (or the one nominal type a typealias provably names), not to a second extension type; conditional or unproven conformances add no unconditional hierarchy edge.
- Extension headers are not symbols: `workspace_symbols`, `search`, `explain`, `packet`, symbol and file listings, and handle lookups resolve a name to the nominal type and reject a handle to a header as stale, and `rename-preview` never edits a header alone. Protocol-extension members remain owned by their protocol for detailed call lookup through conforming structs and classes.
- Swift base clauses follow a typealias to the one class or protocol it provably names, so member navigation, `super` calls, references, call edges, and type hierarchy agree. A generic specialization, unindexed type, or an alias in a file that also extends its target names no proven declaration and adds no edge.
- A base nested in the body of another type (`class W: Other.Base`) resolves through the enclosing type; one declared in an extension stays unproven.
- A concrete type adopting a protocol has an `implements` edge, while a protocol inheriting a protocol keeps `extends` in one file or across files; `findImplementations` of the inherited protocol returns its conforming types, never the refining protocol, and interface inheritance in every other language shares that traversal (see Type hierarchy below).
- Maven/Gradle source sets, `.csproj` compile items, and SwiftPM targets are not read: same-package JVM files outside the directory, and C# or Swift files elsewhere, give `partial` (`strategy_unavailable`). C# global usings additionally use nearest-project directory membership across directories.
- A package-less JVM file is complete only if no other indexed JVM file can join it and all were readable. C# partial-type and Swift extension members follow the same rule.
- A Java or Kotlin file that was not read in full is `incomplete`: it has no usable syntax tree (over the native source limit) or a syntax error reaches the top of its tree (an error that recovery keeps inside a function, class, or lambda body does not). It keeps its package and the names read around the error, and may declare others. Kotlin error recovery is described in the Kotlin section.
- A file that cannot be parsed at all, not even its head, or whose package clause was not read (a syntax error that hides it, such as an unterminated string before it, or comments past the head of a file too large to parse), has no known package and may declare any name in any package.
- A named import from that package stays unresolved while an incomplete file may declare the name, and the importer is marked `parserDegraded`. Every import form asks this of the name it looks up: the type, the owner of a static member, or the type of a wildcard that names no package; its dependency edge asks the same.
- An incomplete Kotlin file may declare any class, function, or typealias. An incomplete Java file may declare a public type only in the file its name spells, but a package-private type under any name, which only an importer of the same package can name.
- A Java import of a type that another file proves still binds, but a Kotlin import is not proven by a class alone, because a function or typealias can share its name.
- A wildcard import of a package still includes the file, and its importer is marked the same way, because the wildcard names every file of the package: an incomplete file may declare names it binds, and a file whose package could not be read may belong to the package.
- An incomplete JVM package wildcard keeps known file dependencies. `goToDefinition`, `findReferences`, `buildSymbolGraphDetailed`, and `previewRename` do not treat Kotlin calls or callable references as proven while unread declarations may add an overload or factory; class type uses, class literals, member-reference type receivers, and Java type imports still navigate. Fully read packages retain argument-count-only selection.

#### Collisions and coverage

- Star imports exposing one name: Python's last wins; Java, Kotlin, and Rust prefer an explicit import; any other overlap is ambiguous (`goToDefinition` `not_found`, references `partial`).
- Java and Kotlin order: explicit import, same-package class, wildcard; inside a class, an inherited non-private method beats all three and same-file top-level functions.
- Java, Kotlin, and C# choose overloads across the whole class hierarchy; two survivors or an unknown-length spread are ambiguous.
- Kotlin `::name`, `this::name`, and `Type::name` name either a property or a function; when both exist, navigation returns `not_found` and references are `partial` unless one kind is absent. Java method references remain method-only. Kotlin calls to a property with a declared function type or callable initializer use its proven argument count beside a same-named method; an unproven property type and an incompatible method leave the call unresolved.
- Private base methods are not inherited, and a static context has no target.
- A same-name use with several candidates or an unproven receiver makes coverage `partial`; an unbound name does not.
- C++ members that hide a same-named base member without taking the call (a static member beside an instance call, or derived overloads of other argument counts) prove the call is not a reference of the hidden member, so its coverage stays `complete`. A call that fits several derived overloads stays unresolved and leaves their coverage `partial`.
- A classified receiver (`new Widget()`, a type name, `this`) excludes a use only when its type and every supertype resolve.
- A generic type parameter is a type variable, never a class, in Kotlin, C#, Go, Java, TypeScript, TSX, Rust, Swift, Python (PEP 695), and C++ templates. A receiver typed by `T` beside a class `T` gives no member target, no call edge, and no reference; reference coverage stays `partial`. A constructed or declared `T` outside the generic scope still resolves to the class.
- The rule covers function, method, class, impl, and `template` parameters, Go receiver parameters (`func (b Box[T])`) and shared constraints (`[K, V I]`); bounds are not solved.

### Calls and call compatibility

- A receiver call is never matched by bare member name against module locals or import aliases.
- Receiver type proof belongs to its syntax site, not just its enclosing function and name; a shadowing block, closure, or parameter cannot reuse another binding's proof.
- An unproven receiver emits no edge outside lexical ECMAScript private-name calls: structural types, non-constructor assignments (`auto b = Box::make()`), generic type parameters, unbound globals (`Math.max()`).
- Several same-name members on one type are dropped unless argument count picks one; an ambiguous inheritance level emits nothing.
- Go-to-definition and the detailed graph agree on call sites, except module top-level calls and computed or parenthesized callees (`(a ?? b)()`, `(f)()`).
- A callback resolving to a parameter or local may have no edge; a literal-valued binding never gets one.
- A call the only candidate cannot accept by argument count still navigates to it; the graph records no edge.
- Call hierarchy follows only resolved `calls` edges between indexed callables; ambiguous or unproven bindings emit no edge.
- Not claimed: overload, virtual, trait, or interface dispatch, function pointers, macros, reflection, dynamic sends, name-only guesses; `includeHeuristic` adds no edges.
- Call-compatibility hints compare changed arity with resolved callsites (`callCompatibility`); they are not type checking, overload resolution, dispatch, macro expansion, or data-flow inference.
- Same-file overload sets are skipped; member callsites count only through proven receivers; unknown spread lengths give no hint.

### Imports and dependency edges

- Java, Kotlin, C#, PHP, and Python symbol indexes start at the nearest language manifest (Maven or Gradle, `.csproj`, `composer.json`, `pyproject`), so same-named sibling-workspace packages do not bind.
- A named import missing from a fully read JVM package stays external, with no guessed file edge or parser degradation; package membership combines Java and Kotlin declarations. Java imports Kotlin types, not top-level functions, and a matching filename alone does not prove a declaration in a complete file. Path fallback remains available for an unknown package-shaped owner such as `p.Outer.Inner`.
- `buildProjectIndexIncremental` rechecks Java, Kotlin, C#, PHP, and C++ declaration imports only when a deleted, renamed, added, or edited declaration file removes or adds an imported name. An unresolved binding that names such a name resolves again, so deleting or renaming one of two duplicate declarations binds the survivor; a resolved binding that spells an added name extracts again, so a restored duplicate is ambiguous again.
- Body edits never visit importers, and C++ rechecks consider named modules, not includes. Disk-cache bindings match cold builds for navigation, references, and detailed graphs; unrelated importers stay cached.
- PHP rechecks compare each file's role-qualified declarations, namespaces, and the namespaces that hold them, so a namespace-only move or a class that becomes a function rechecks the importers that name it. A file whose syntax errors appear, are fixed, or are deleted with it re-resolves every unresolved PHP import, because an unreadable file proves any import.
- A Java or Kotlin file that gains or loses a top-level syntax error, or is added or deleted while it has one, makes its package's declarations uncertain without changing any name, so every cached import that names that package (resolved or not) extracts again; a file whose package clause is unreadable rechecks every Java and Kotlin import.
- A deleted declaration file with no cached module leaves no record of its names, so every unresolved import of its language group (Java and Kotlin together) resolves again. Memory-cache builds group Java and Kotlin the same way, so deleting a Java duplicate rebinds Kotlin importers.
- Known incremental gaps, matched by a cold build only after the importer changes or the cache is rebuilt: adding or removing `package lib` while the simple name stays the same does not recheck importers in the unnamed package; a Kotlin declaration that changes role (an interface to a function of the same name) does not recheck a Java importer; toggling C# `partial` with unchanged names does not recheck importers.
- Known gaps of the same kind outside declaration imports: creating or removing an empty directory beside `pkg/__init__.py`, which a cold build binds as the PEP 420 submodule of `from pkg import name`, is not seen until the importer or `pkg/__init__.py` changes or a module is added to or deleted from `pkg`; pointing a Rust `mod` declaration at another existing file with `#[path]` keeps the `use` targets of other files.
- A warm build does not re-resolve a directory import written as dots between other segments (`import "../sub/.."`) when the directory's `index` file is added or restored; only a specifier of dots alone is. A cold build binds it.
- A warm build re-resolves PHP, Go, Java, and Kotlin files when the nearest `composer.json`, `go.mod`, or `go.work` above them changes, or a Maven or Gradle build file appears or disappears there. An edit to any `go.mod` below a `go.work`, even one the `go.work` does not use, extracts again every file the `go.work` governs, and a graph delta asks for a full reload. It tracks only manifests that discovery lists under the exact name the resolver reads: one that an include or ignore filter or an explicit file list leaves out, one whose name differs only in letter case on a case-insensitive file system, and a `go.work` `use` directory outside the `go.work`'s own directory, are not seen. A cold build reads them.
- A previously resolved relative JSON import is rechecked when a higher-priority ignored source appears, changes physical target, moves, or disappears. These cases can stay stale until the importer changes or the cache is cleared: a formerly unresolved import whose ignored source appears, an indexed source shadowed by an ignored higher-priority source, an out-of-root symlink shadow that appears where no source existed, and JSON targets reached through TypeScript path mappings or workspace aliases.
- A warm build and an agent session follow the TypeScript configs that a resolution read: each config, every file it extends through a chain or a package-style `extends`, and each `extends` target that was missing, which is the relative path it names or the file of that name in a `node_modules` directory of the project. An edit, creation, deletion, or restoration of any of them refreshes the index. A package that is installed later and that only a `main` or `exports` entry resolves, and a copy in a closer `node_modules` directory that shadows a resolved one, are not seen until the importer changes or the cache is rebuilt; a cold build reads them. A long-lived process also keeps the path that Node first resolved for a package target, so a target that a package manager reinstalls at another path is not found until the process restarts.
- Retargeting an in-root source symlink outside the project can make its importers extract again on every build while the shadow remains.
- Full disk builds reuse candidate records. A damaged record that still passes validation can miss a target change until its importer changes or the cache is cleared; this has not been observed in normal operation.
- In-memory candidate reuse is limited to 128 projects, not by bytes. One 100,000-file measurement used about 360 bytes per file for the recorded file scopes.
- Kotlin named imports can target a class, function, or typealias in the default package; incomplete or unreadable files still make an unproven import partial. Java cannot import a default-package declaration.
- A directory is a file edge only where the runtime treats it as a module (Python packages, PEP 420 namespace directories, Go packages).
- Opt-in dynamic import heuristics (`graph.dynamicImportHeuristics`, `--dynamic-import-heuristics`) fold only static paths (`path.join`, `importlib.import_module`, `require File.join(__dir__, ...)`, `__DIR__`-rooted PHP includes); computed names are not inferred.

### Type hierarchy, rename, and duplicates

- Type hierarchy covers TypeScript, JavaScript, Java, C#, Rust, Swift, C++, Python, Kotlin, PHP, Ruby, and Go (`extends`, `implements`, `impl Trait for Type`, embedding, traits, mixins).
- Only the direct base is a hierarchy edge: type arguments (`Base<Payload>`) and qualifiers (`Ns.Base`, `Ns::Base`) are never read as bases.
- An interface that extends or embeds interfaces records `extends` (`interface B extends A` in Java, TypeScript, and PHP; `interface B : A` in C# and Kotlin; Swift `protocol B: A`; a Go interface embedding an interface); only a class, struct, record, enum, object, or struct embedding records `implements`. `supertypes` lists the parent, and `implementations` of the parent returns the concrete types reached through the child, never the child.
- A C# base-list entry that resolves to an interface is `implements` in any file, and only a first entry that resolves to a class is `extends`.
- A Kotlin base-list entry written as a constructor call (`Base(args)`) is `extends`. Kotlin requires every other class to initialize its base class that way, so a bare entry is `implements`, except in a class that declares only secondary constructors (`class V : Base { constructor() : super(1) }`): there it is `extends` when it resolves to a class and `implements` when it resolves to an interface, and a typealias, qualified name (`Outer.Inner`), or unresolved entry records no edge.
- A function-type supertype (`(Event) -> Unit`, `suspend () -> Unit`) records no edge in any class, and its parameter and return types are never bases.
- `super.run()` in such a class, and in a class that lists its base class after an interface, reaches the base class in go-to-definition, references, and the detailed graph; elsewhere a qualified Kotlin supertype is still read by its first segment.
- A type's base clause is read from its own declaration, never a nested type's or a call in its body. A TypeScript namespace-qualified heritage type (`implements ns.Contract`) records no edge and leaves the heritage unproven, because its bare name would bind a same-named local. Rust supertrait bounds (`trait B: A`) record no edge: rustc requires `impl A for T` beside `impl B for T`, so `implementations` of `A` still finds every implementer.
- A qualified base resolves through its qualifier, never by its last name or by the qualifier itself, in `buildSymbolGraphDetailed`, `goToDefinition`, `findReferences`, and member navigation.
- This covers a Python module attribute (`other.Base`, `pkg.mod.Base`), a Ruby constant path (`Other::Base`, also `include Other::Mixin`), a Swift type nested in the body of another, a Go package type, a JavaScript namespace member, and a Java or Kotlin type reached through a package or an enclosing type (`other.Base`, `Outer.Inner`).
- A Ruby constant path is searched through the modules around the class (`Inner::Base` inside `module Outer` is `Outer::Inner::Base`, `::Base` is the top-level class, `self::Base` is the enclosing module's), and a Ruby superclass chosen by a ternary is unproven.
- A base entry that calls something (Python `class A(make_base())`, Ruby `Other.const_get(:Base)`, `Struct.new(...)`, `Class.new(Base)`) names no class: neither its callee chain nor its arguments is a base, and the heritage stays unproven (`partial` coverage). A qualifier no project file declares (`django.db.models.Model`, `ActiveRecord::Base`, `UIKit.UIView`) records no edge.
- A Python base through a class (`Outer.Inner`), a Swift base nested in an extension or a generic owner, and a JVM base whose package is ambiguous or unread stay unproven in member navigation (`partial` coverage), and Go promoted-member navigation does not read a package-qualified embedded type (`not_found`). `goToDefinition` on the last name of a Ruby constant whose declared qualifier proves no single export (a module reopened in several files) keeps the bare-name lookup.
- A Python `import pkg.mod` binds the package `pkg` and loads the submodule: `pkg.x` is an attribute of `pkg/__init__.py` (a base `pkg.Base`, a call `pkg.helper()`), `pkg.mod` is the submodule, and `pkg.mod.x` an attribute of it. After `import pkg.sub.mod`, `pkg.sub.x` reads `pkg/sub/__init__.py`.
- Expression resolution, `goToDefinition`, `findReferences`, call edges, and base lists agree, a name only the submodule declares is `not_found` through `pkg`, and a package without an indexed `__init__.py` (a namespace package) names only its submodules. `import pkg.mod as m` binds the submodule alone. The dependency edge of the import still points at the leaf module it loads.
- A warm update does not notice an ignored or otherwise unlisted Python module appearing or going that a `from pkg import name` binds (`name.py`, `name.pyi`, or `name/` beside the package initializer): the importer keeps its bindings until the cache is rebuilt from scratch, or until the importer or the package initializer changes. A module added to or deleted from the listing rebinds its importers as before. An agent session's freshness check does not notice such a module either, and a formerly unresolved `import pkg.hidden` keeps its `external` target until its importer changes.
- Ruby qualified namespace reopenings resolve their root in the enclosing lexical namespaces or at top level before using the reopened path. An unproven root does not select a same-named base.
- Python dotted import phrases follow the effective receiver binding at each use, including rebinding and parameter shadowing. A dotted import in another function or a conditional does not prove that a package attribute was replaced; earlier unconditional imports in the module or the same function can do so.
- C# receiver member lookup reads the members of an interface's base interfaces (`c.Run()` on an `IChild` receiver reaches `IParent.Run`); a class exposes only its base class chain, and an interface container's inherited members still cannot hide a `using` alias.
- Edges need both declarations indexed; external bases, structural typing, metaprogrammed mixins, protocol extensions, and name-only member matches are not inferred.
- `implementations` covers interface or trait members and declared abstract or virtual overrides with proven implementers; ambiguous overloads are rejected.
- Rename preview and refactor plans are not compiler-grade: `rename.safe` stays false for unsupported dispatch, unresolved external symbols, ambiguous scopes, stale evidence, conflicts, and omissions.
- TypeScript and JavaScript rename is unsafe when an explicit export alias (`export { x as x }`) is reachable from a namespace member use, including through `export *`, `export * as ns`, and named re-exports of a namespace.
- Duplicate detection compares same-language units and masks import declarations first.
- Dynamic Ruby load paths, other Zig builtins, HTML dependencies, SQL object references, and Rust inline module bodies are not masked.

### Identifiers and file extensions

- Extra extensions: `.pyw` (Python), `.rbw`/`.rake`/`.gemspec` (Ruby), `.ktm` (Kotlin), `.csx` (C#), `.phtml`/`.php4`/`.php8` (PHP), `.xhtml` (HTML), `.ddl`/`.pgsql`/`.mysql` (SQL).
- Identifier equality: Python NFKC, Rust NFC, Java and C# ignore formatting characters; Kotlin and Swift remove identifier backticks but preserve case. Kotlin, Go, and JS/TS otherwise compare code points.
- Explicit links and includes resolve to aliases (`href="page.xhtml"`, `include 'partial.phtml'`); extensionless imports do not (`import util` is not `util.pyw`).
- Unsupported, with no grammar pinned: `.sass` (indented Sass produces an ERROR node for every rule under `arborium-scss`), Objective-C (`.m`/`.mm`), Stylus (`.styl`), Go templates (`.templ`), Zig manifests (`.zon`).

## TypeScript, TSX, and JavaScript

- TypeScript and TSX type parameters (`<T>` on a function, method, class, interface, alias, call or construct signature, or function type) are type bindings scoped to their declaration: goto and references bind a type use to the parameter, and a value of the same spelling is unaffected.
- Variance modifiers (`in T`, `out T`, `in out T`) parse as errors in the pinned grammar, and the parameter's real name binds all the same. Mapped-type keys and `infer` names are not modeled: a use of one resolves to nothing, or to a same-named outer type when one exists.
- `findReferences` reads default values (`a = K`), `type B = A`, shorthand properties, `import { X }; export { X }` forwards, and `export { X as Y }` alias tokens. JSDoc types (`@param {X}`, `{@link X}`) and JSDoc `@param name` tags are not parsed, so they are neither references nor a reason for `partial` coverage.
- Rename previews edit a shorthand property use `{ X }` as `{ X: Renamed }` and stay unsafe through a default-import barrel. The pinned JavaScript grammar does not expose the `default` alias of `export { D as default }`, so that clause is not indexed in JavaScript.

- Class fields, declaration-only overloads, and named `namespace`/`module` declarations are indexed; `declare module "ambient"` is a chunk, not a named export.
- TypeScript and TSX parse adjacent semicolonless generic call signatures that start with `<`, preserving later type aliases, overloaded members, and exported values for navigation and references, including in declarations and embedded Vue/Svelte TypeScript scripts. A semicolonless signature after `import("x").Foo<T>` can still leave a parse `ERROR`. Generic type parameter lookup and detailed type-reference `uses` edges remain limited separately.
- TSX ends `return` before a newline followed by `<div />` or `<T,>(x) => x`; JavaScript/JSX still treats the JSX expression as the return value.
- In interfaces and type literals, a method name split from its generic signature (`m\n<T>()`) is indexed as one method, including optional names, `readonly`, and the other modifiers carried by a property signature that TypeScript parses as a `MethodSignature`. String, numeric, and computed names retain the same spelling-based indexing as ordinary methods; computed-name expression evaluation is not inferred.
- Adjacent split class methods, including decorators, accessibility, `static`, `override`, `abstract`, and `async`, retain their function kind, argument counts, and abstract-member metadata instead of becoming fields; invalid `readonly`, `declare`, and `accessor` class methods are not recovered.
- Explicit separators, annotations, and construct signatures (`new\n<T>()` or `new\n()`) do not become named methods; ordinary property signatures stay unindexed, and remaining class grammar-recovery errors keep references partial and `rename-preview` unsafe even when its known edits are correct.
- Generic signature type parameters can incorrectly bind a same-named outer alias instead of their own declaration; this pre-existing lookup limit is tracked in [#557](https://github.com/lzehrung/codegraph/issues/557).
- `package.json#exports` follows Node; custom `--conditions`, `browser`, `types`, `deno`, `worker`, import attributes, and `#imports` are not modeled.
- `module.exports = { ...source }` expands static imports and local literals; unresolved spreads stay namespace-reexport markers; `obj.prop = localVar` is not an export.
- AngularJS heuristic file edges require `angular.module(...)` in the referring JS, TS, or TSX file; generic `controller` or `templateUrl` objects do not count. Controller and injected names resolve against all indexed registrations in cold, incremental, and full `collectGraph` builds; unresolved names remain external. These are heuristic graph edges, not proven symbol navigation.
- AngularJS DI heuristics read identifier parameter names from JS/TS/TSX syntax, including optional and defaulted parameters, not type annotations or destructuring patterns. Function-parameter names are omitted when a source exceeds the native 8 MiB parse limit; explicit string-array DI names remain available. Inline annotation arrays and `$inject` arrays retain their quoted names.
- `refs` marks named re-exports `via.reexport: true` (non-executable); star and namespace re-exports have no source-symbol token.
- `goto`, `refs`, and `rename-preview` follow unambiguous names through `export *` cycles independently of module and lookup order. Named re-exports take precedence even within a cycle; missing names stay unresolved, and competing definitions remain ambiguous through additional barrels or sibling export routes.
- A call through a nested namespace chain (`A.B.f()`) resolves in neither go-to-definition nor the graph.

## Python

- A package import resolves to `__init__.py`/`__init__.pyi`, else a PEP 420 namespace directory with importable members; an empty directory stays unresolved.
- `if TYPE_CHECKING:` and `if typing.TYPE_CHECKING:` imports are type-only; `if not TYPE_CHECKING:`, its `else`, and other guards stay runtime.
- Conditional and function-suite imports are not module re-exports; an unresolved relative import keeps its written specifier (`.missing`).
- Star re-exports retain Python's later binding through nested modules, including repeated imports from the same source. A later star that lacks the name or excludes a local via `__all__` does not replace the earlier binding; an explicit named import can still access that local.
- `findReferences` and `goToDefinition` distinguish module-level uses before an import from function-body uses of the final module binding; a later import does not leave false references on the earlier local declaration. A module-level use resolves to the explicit import a later same-named `def` replaces, and a star import after that use cannot replace its target. Star-only reads before a later same-named `def` remain unresolved.
- An intervening star with external, unindexed, parser-incomplete, or unchecked forwarded bindings of the requested name leaves navigation unresolved and reference coverage partial, unless a later explicit import or proven star binding overrides it; unrelated imports do not block it.
- Qualified value patterns in `match` are not captures.
- `self`/`cls` members resolve, including `__init__` attributes and `svc = Service()` locals; factory-assigned and unannotated receivers stay unproven.
- Default-argument expressions use their enclosing scope and do not declare parameters. A function's own default reads an earlier same-named binding in that scope, or stays unresolved when the function-local name is not yet bound; its body sees the new binding. A class member called in a default expression before a same-named keyword-only parameter resolves through the class; calls through that parameter in the body stay unproven and emit no edge.
- A `self.x` or instance receiver reaches a property (`@property`, `property(...)`, or a replacing `@x.getter`/`@x.setter`) of its class or a base class before an instance attribute set by `self.x = value`.
- The last class-level binding of the name decides: `property(...)`, `@property`, and `@x.getter` each make a new property and are its target, `@x.setter` and `@x.deleter` keep the earlier one as the target, and any other binding, such as a later `x = 0`, replaces it. An annotation without a value (`x: int`) binds nothing, so it hides no base property; a plain class attribute found first does.
- With several bases the method resolution order is not rebuilt: the property is the one of the class that every other class binding `x` derives from, at whatever level it sits, and `self.x` stays unresolved when the nearest bindings disagree (a plain attribute in one base, a property in an unrelated one) or when unrelated bases each bind a property. References to a property accessor are `partial`.

## PHP

- Namespace names and ordinary variable uses are not symbols; a function declared inside another function is file-local.
- Class, function, and method names match ASCII-case-insensitively; variables, properties, enum cases, and constants are case-sensitive.
- Bare function calls and constant reads do not bind trait methods or properties, even inside a using class. Trait members remain non-exported member symbols in `workspace_symbols` and are not unused file exports.
- A constant read resolves in PHP's namespace order: `CurrentNamespace\NAME`, then the global `NAME` for an unqualified name, with no fallback for `\NAME`, `namespace\NAME`, or a qualified name (its first segment follows `use` namespace aliases); a `use const` alias binds the unqualified name first. A constant of another namespace with the same spelling is never the target.
- Constants resolve project-wide, as functions do, without requiring an include. Several declarations of the chosen spelling leave the read unresolved unless the reading file requires exactly one of their files, and the coverage of every competing constant stays partial, so `findUnusedExports` does not report it. `define()` constants are not indexed.
- Bare and qualified PHP calls use the declared function's ASCII-case-insensitive name; classes resolve through the enclosing namespace and `use` aliases rather than a same-named class elsewhere, including `use` declaration sites in full projects. `parent::method()` reaches the base method, including a method declared on an ancestor of the base or composed from its traits.
- A using class sees concrete trait methods composed into it, including through traits those traits use at any depth (a trait's own method before the traits it uses), before inherited methods but after its own declarations. A trait chain is followed 16 levels deep; beyond that the lookup continues with inherited classes.
- A trait that no indexed declaration names (a vendor trait, such as `use \Vendor\Notifiable;`) may declare any name. When the class, its indexed traits, and the traits those use name no member, the call stays unresolved with the reason "A composed PHP trait is not indexed and may declare this member" rather than selecting an inherited method, and `parent::` from a subclass of such a class does too.
- A class that composes only indexed traits is unaffected, and so are a member the class or an indexed trait declares and a `parent::` call from a class whose own trait is unindexed.
- Reference coverage of every definition with that name is `partial` with the reason `unindexed_trait`, including definitions in unrelated classes, so a rename of such a method is unsafe and `findUnusedExports` skips it.
- Abstract trait requirements defer to concrete class or ancestor methods through a using-class receiver; calls inside the trait bind its own abstract declaration in `goToDefinition`, `findReferences`, and `buildSymbolGraphDetailed`.
- Adapted `use` clauses retain their `trait` edges and unaffected methods, and `as` retains the original method. `insteadof`-selected names and new `as` aliases remain unresolved with partial reference coverage, including through subclasses and `parent::`, rather than selecting an inherited decoy.
- Declared or constructed instance receivers also reach trait methods. A trait's property read binds one provably unique using class's promoted property. Multiple using classes leave the trait property unresolved and each candidate's reference coverage partial.
- Composer PSR-0, PSR-4, classmap, and `autoload.files` drive first-party resolution; autoload machinery is never a dependency edge.
- A warm build extracts again every PHP file a composer.json governs once a file its `autoload.files` or `autoload-dev.files` lists is added or restored. Only the composer.json files above the added file are read: after an entry outside its composer.json's directory (`../shared/helpers.php`) is restored, a PHP file with no `use` or include misses it until that file changes.
- `use`, `use function`, and `use const` path candidates must declare the qualified name in the matching symbol namespace when their source can be read and fully parsed. Plain paths and Composer PSR-0/PSR-4 mappings stay external after a declaration is renamed away; cold, disk, and memory builds agree.
- Declaration checks reuse native extraction or cached own-file facts; namespace ownership uses a linear tree pass, including semicolon and braced namespaces. Namespace-prefix file bindings such as `use App\Models;` followed by `Models\User` and fallback paths for unreadable, unparsed, or syntactically incomplete files remain unchanged across cache reloads ([PHP import rules](https://www.php.net/manual/en/language.namespaces.importing.php), [PSR-4](https://www.php-fig.org/psr/psr-4/)).

## Go

- Blank range identifiers and type names such as `int` are not indexed.
- Cross-package access resolves only exported (capitalized) names, via `pkg.Name` or an imported-type receiver (`v := pkg.T{}; v.Method()`).
- A receiver from `GoBox{}`, `&GoBox{}`, or `var b GoBox` resolves; interface-typed and factory-assigned receivers emit no edge.

## Java

- A Java record component resolves in its record body, compact constructor, and inner classes after a nearer binding. A component named like its type is not bound; an explicit accessor reads the method.
- Pattern variables in a proven `if` condition, its `&&` right side and body, and a switch rule bind to their declarations; other flow shapes can stay unresolved with partial coverage. A positive-only `instanceof` does not hide a field in its `else` branch, and the consequence of a negated pattern ternary can read a field. Patterns do not escape their lambda, conditional operand, block, or enclosing member.
- Implicit and explicit lambda parameters bind in their own lambda; unmodeled loop, `catch`, and resource variables stay unresolved instead of naming a component.
- A bare enum switch label resolves to a constant of the subject's proven enum type when the subject is an identifier, optionally parenthesized, bound to a declared parameter, local, field, typed enhanced-for variable, or proven `instanceof` variable. A field selected through `this` or a proven receiver also supplies its declared enum type.
- Declared integral, `String`, and boxed integral selectors (`Byte`, `Short`, `Integer`, `Character`, also `java.lang.`-qualified) retain ordinary constant-variable lookup. A project enum that shadows a boxed type name still owns its labels.
- Calls, casts, array elements, and inferred iteration types do not prove the enum, and parameters and non-final locals are excluded as labels. When the subject's type is unproven, ordinary lookup applies unless a constant field and a reachable enum constant share the label's name; that label stays unresolved, and the references of the enclosing class's field and of the enum constant (also one declared in another same-package file) are partial with unsafe rename previews.
- This package-peer uncertainty never extends to constant fields of other classes, including one the label could reach through an enclosing or inherited type, such as a superclass field in another same-package file.
- Annotation element keys resolve through the annotation type to its declared element method when that owner is proven. An unproven annotation type or element stays unresolved instead of naming an enclosing field. Its key is no candidate reference of a field, parameter, or ordinary method, so it does not make their coverage partial.
- A Java method call used as a receiver (`delegate().read()`) never binds `delegate` to a same-named field. When the method's return type is not proven, the selected member can stay unresolved instead of following the field's type.
- `record` is a class-kind symbol with positional components indexed as variable-kind members; renaming a constructor is a definition change. Record body members do not resolve as bare package-imported names; qualified member calls retain their normal navigation and references.
- A package-private member called from another package (a compile error) is not rejected.
- `super`, `this`, and bare member calls inside an anonymous class body (`new Base() { ... }`) resolve through that body's own members and base type, then the enclosing type for names the body lacks; the base type and constructor arguments belong to the enclosing type.
- The base is the creation's type name, read like any other Java type name (a package-qualified `new pkg.Base() { ... }` included), so a base qualified by an enclosing instance (`outer.new Inner() { ... }`) and a base outside the project leave `super` and inherited members `not_found`. Enum constant bodies are not anonymous owners and resolve through the enum declaration.
- PHP anonymous classes and JavaScript and TypeScript class expressions follow the same rule, except that a JavaScript or TypeScript base named by a parameter (`(Base) => class extends Base { ... }`) or qualified by one (`(ns) => class extends ns.Base { ... }`) is unproven.
- A top-level type without `public` is visible only in its own package.
- Wildcard imports bind only top-level package types, never Kotlin functions, class methods, enum constants, or nested types.

## C

- C has no methods on types, so a struct function-pointer call emits no receiver edge. It is the one source language outside `receiverAwareLanguages`.
- Struct, union, and enum tags are a separate namespace from typedefs and ordinary names; a block-scope forward tag can hide an outer tag.
- An unresolved intermediate include does not hide a separately resolved declaration from another included header.
- An include of a header with an extension no C or C++ language claims (`#include "x.h++"`) names a file the index never lists, so a warm build does not re-resolve the include when that file is added or restored; a cold build resolves it. The same holds for any import of an unindexed file.

## C++

- Exports use qualified names (`tools::run`); namespace-level `using` and inline namespaces add aliases, function-local `using` does not.
- A bare name that is not visible gives no result, reference, or edge.
- Typedefs through pointer, array, and function declarators are indexed; pointer-to-member typedefs and macro-expanded typedef uses are not.
- Declarations inside include guards, namespaces, and templates are exported; `static` and function-body declarations are not.
- Template parameters in functions, classes, aliases, variables, member templates, and out-of-line member definitions bind only inside their `template_declaration`. Defaulted, variadic, constrained, and non-type parameters follow the same rule; an inner template-template parameter is visible only in its own parameter list, and an unnamed non-type parameter declares no name. A same-named class or value still binds outside the template, including in C++ `.h` headers, and the template's own declared name remains visible in its enclosing scope.
- A `.h` file parses as C++ when its first 8000 characters hold a C++ signal, else as C.
- Signals: keyword `class`, `namespace`, `template`, `typename`, `constexpr`, `operator` (an identifier such as `int class;` does not count), `using namespace`, `using X = Y`, `concept`, `co_await`, `::`, `import`.
- `export module foo;` is a class-kind symbol; a first-party `import foo;` resolves like `#include`; `import std;` stays external; a module declared twice is unresolved.
- Module partitions are unsupported: `import :part;` and `import foo:part;` emit no import edge.
- Header units resolve like the matching `#include`; a module name ending in a source extension is read as a file path.
- A prototype and definition with one signature are one callable.
- Arity picks a candidate only when exactly one exact, default, or variadic candidate fits; overlapping candidates stay unresolved.
- Parameter matching treats arrays and function types as pointers and drops top-level `const`/`volatile`; pointee qualifiers and references stay significant; opaque named types and unmodeled declarators stay as written.
- Impact hints warn on arity mismatches that navigation omits; shadowed names and ambiguous overloads are excluded.
- Qualified bases (`ns::Base`) resolve by full path; a missing one never falls back to an unqualified class.

## C#

- Symbols: `struct`, `delegate`, fields, events, properties, `record` types (class kind); not constructors, destructors, operators, conversion operators, indexers.
- A C# 11 `file` type stays in its file.
- Extension methods resolve through their static class (`Ext.M(value)`); `value.M()` needs type inference and is unresolved.
- `using N;` imports types of `N` from every file of the importer's project, not nested namespaces.
- `N.Type` resolves from the use file's directory plus directories declaring `N`.
- `using N.T` binds the one file declaring `T`; ambiguous or unreadable sets stay unresolved.
- A dotted type name (`N.T`) never binds a path-like file (`N/T.cs`) once a project file declares namespace `N`: a type the lookup does not find, such as the generic `T<U>`, stays external.
- A bare `using Foo` binds a same-named project file before an npm workspace package.
- A `using` never binds another language's file (`using System;` beside `system.ts`).
- `using X = Y;` adds an edge to `Y`; `extern alias` adds none.
- Declared and constructed receiver proofs compare `value` and `@value` as one binding name; verbatim spelling does not make a value a static type receiver.
- `goToDefinition`, `findReferences`, and `buildSymbolGraphDetailed` resolve member calls on locals and parameters whose declared or constructed type is namespace-qualified (`N.Type`, `global::N.Type`, or `X::Type` for a namespace alias). Type names retain their namespace and alias shadowing rules; a same-named value does not hide a type-only name.
- Generic receiver types (`Prompt<T>`, `Prompt<int>`) match the declaration's own type-argument count, keeping same-named generic arities and non-generic types separate in `goToDefinition`, `findReferences`, and `buildSymbolGraphDetailed`. Bare names without type arguments do not bind generic-only declarations.
- A generic parameter list split from its declaration name by `#if` / `#else` is not attached to that declaration by the native grammar. Its arity is unproven, so an instantiated type use stays `not_found` and emits no heritage edge rather than treating the declaration as a non-generic namesake.
- Qualified receiver types follow nearer enclosing-type members through the existing dotted nested-type lookup. An unproven type root, or a missing nested type, stays unresolved with partial reference coverage rather than selecting a global namespace namesake. Namespace-root matching treats `Values` and `@Values` equally, including keyword roots such as `@class`.
- C# bare and dotted roots search the nested types and members that an enclosing type receives from its other partial parts and its project base classes, then each enclosing namespace's own namespace/type members (the global namespace's types included) before that namespace's using directives, proceeding outward. Accessible nested types from `using static` participate alongside ordinary namespace imports, and a bare name binds only a type without type parameters.
- Ambiguous roots give `not_found`, `partial` reference coverage, and no call edge instead of falling back to a namespace decoy, while a part scan or base that cannot be proven, or a project file without a syntax tree, leaves an ordinary root to the namespace lookup. Explicit aliases and `global::B.Nested` retain their qualification, and a value member of another part or a base hides a dotted root unless its type has the member's own name (`Color Color`).
- A type declared in another directory, a global-namespace type included, is not found by its bare name; a root that names one stays unresolved instead of binding a same-named type from a using. `findReferences` of a nested type that a project base class declares does not search the uses in derived types, although `goToDefinition` and `buildSymbolGraphDetailed` resolve them.
- External assemblies and namespaces are not indexed. A type supplied only by an external namespace cannot participate in root lookup or make an indexed root ambiguous; adding an unresolved external using does not hide a proven project namespace or type.
- An alias for a namespace split across files stays unresolved; one with no first-party declaration stays external.
- `X::Target` and `global::Ns.Target` resolve against same-directory declarations; `X.Type.Member` needs a single-file alias binding.
- `X::Type` and `X.Type` stay unresolved while a project C# file has no readable syntax tree.
- A `using static N.T;`, or a `using X = N.T;` whose namespace `N` a readable file declares, stays external while a project C# file cannot be read, even one that discovery ignores. The importer counts as degraded in `analysis`, and the next build that changes a file extracts it again. A plain `using N;` is not counted: it binds any readable file that declares `N`.
- An alias use `X.Type` is unresolved when a namespace nearer than the alias's own declares a namespace or non-generic type `X`: any enclosing namespace for an alias before every namespace, only namespaces below the alias's own for one inside a block namespace or after a file-scoped header.
- C# expression receivers bound to parameters, locals, fields, properties, lambda parameters, `foreach` variables (including deconstruction), catch variables, pattern variables, or `out` variables do not fall back to same-named `using` aliases in `goToDefinition`, `findReferences`, or `buildSymbolGraphDetailed`. Local functions and nested types also hide the alias; nested types resolve their own proven members.
- Catch and `for` bindings end with their statement; `foreach` bindings exclude the collection expression. Unproven receivers and declaration names emit no alias-use edge, and leaving a binding's scope restores the alias.
- C# record positional and primary-constructor parameters resolve in their declaration after closer binders and members. A derived record reads an inherited property in its body, but its own parameter in base arguments and initializers; a base-constructor argument is never an `implements` edge. Members of unread partial parts or base types leave the answer unresolved with partial coverage, and a parameter named like its own type remains unbound.
- C# member reads, calls, and references use the explicitly declared type of the visible local, parameter, or field binding, whatever its initializer. Operator, conversion-operator, and anonymous-method parameters have their own function scopes and deconstruction locals their own bindings, so they never borrow an outer receiver's type; a typed anonymous-method parameter proves its own receiver, and unproven members keep references partial.
- Anonymous-method parameters, `var (a, b)` deconstruction names, and recursive-pattern designations bind for `goToDefinition` and `findReferences` but are not workspace symbols or rename-preview targets.
- Typed deconstruction, pattern, and `out` discard designations do not hide a same-named value; repeated `_` lambda parameters are discards, while a lone `_`, an ordinary local, and `@_` remain bindings. A plain `out _` uses an in-scope `_` value when one exists.
- An implicitly typed lambda parameter that shadows a same-named typed field or local is not a proven receiver.
- Positional record and record-struct properties resolve through proven receivers, including cross-file typed parameters, explicitly typed locals regardless of initializer, nested records, and records with proven project bases or interfaces. Explicit same-named properties or fields remain the members; a repeated inherited positional property belongs to the base record. Class and struct primary-constructor parameters are not properties.
- Partial records, unresolved base classes (including nested, generic, or other-project bases), unproved property shapes, and unproven receivers keep reference coverage partial and rename unsafe when a possible member read exists.
- Conditional member reads (`p?.Name`) and extended property patterns (`{ Home.City: ... }`) remain unproved; matching member reference queries report partial coverage and rename unsafe rather than claiming to include these reads. Extended-pattern segments never become lexical references of same-named parameters.
- Rename previews do not independently rename an interface member with project implementers or a member whose proven type hierarchy implements that interface member. This includes positional and explicit record properties, class properties, methods, partial-type parts, and members inherited by an implementing subclass; unproven ancestry stays unsafe. Unrelated same-named members and ordinary constructor parameters remain separate.
- Private and default-private class/struct members and ordinary static members remain independently renameable despite external bases. Explicit interface implementations and proven static interface contracts remain unsafe. Abstract, virtual, and override members also remain unsafe when a project base or derived type declares the same member, including positional record properties overriding abstract properties. Overrides without an indexed base declaration remain unsafe, including implicit `object` members on classes, structs, and records.
- Object initializer, `with`, and property-pattern names resolve through an explicit, declared, or directly constructed receiver type when it is proven; named arguments resolve to a uniquely selected indexed method, constructor, or local-function parameter. A label split from its colon by preprocessor directives remains unresolved with partial coverage when the grammar reports a parse error. Anonymous-object and tuple labels and unproven owners remain unresolved with partial coverage.
- Field and property initializer `out` and pattern variables are scoped to that initializer. Java and C# member selectors do not count as lexical references of same-named locals or ordinary parameters; a C# record's positional parameters also declare properties and keep unproven selectors as partial reference candidates.
- `out` and pattern variables declared in a `foreach` collection expression are visible within that loop, unlike iteration variables (including typed tuple designations) and variables declared in an unbraced body. A `while` condition variable is visible in its body but not after the loop; switch-expression pattern and guard variables are confined to their own arm.
- Switch statement label and guard variables stay within their section, while locals declared in section statements share the switch body and governing-expression variables retain their enclosing scope.
- The pinned C# grammar does not parse all list and slice patterns. A possible typed or `var` designation recovered in a list or slice, and same-named bare value uses in the same function body, stay unresolved; affected references have partial coverage and rename previews are unsafe. Query recovery does not introduce such a designation, and nested function bodies and type-only names retain their own lookup.
- A query range variable recovered from a parse error can appear as a candidate reference of a same-named field; coverage stays partial.
- Query range variables bind after their source expression, with join keys and `into` continuations restricted to their query scopes. A range variable spelled `_` remains a binding, including when recovery parses `from _` as a declaration expression. Declarations in the first `from` source and a join's inner source bind in the enclosing scope; declarations in other query clauses remain within that clause.
- A multiplication parsed as a pointer declaration in an argument does not create a local; real pointer declarations in unsafe code remain bindings. An unresolved receiver's selector does not make references of a same-named ordinary parameter partial.
- A C# method, constructor, or local-function parameter is visible in attribute arguments on that callable or its parameters, including `nameof` reads before the parameter declaration.
- C# attribute names look up the plain and the `Attribute`-suffixed type together: one match settles `[Marker]` and `[Marker()]`, `@Marker` and an explicit suffix never add the other spelling, and both an attribute class and an attribute-class suffixed twin is ambiguous (`not_found`).
- A qualified attribute name (`[Lib.Marker]`) still resolves only its exact spelling, and an attribute class declared without a provable `...Attribute` base cannot be preferred over a same-named twin. Rename previews mark the suffix-less spelling of an attribute class unsafe.
- C# type-only names (method return types, annotations, construction, generic arguments, attributes, `typeof`, casts, `as`/`is` type operands, and catch types) reach aliases beside same-named fields, properties, or methods. An accessible inherited nested type instead hides the alias in every type position; an unproven project base chain leaves these uses `not_found` with partial coverage.
- The grammar parses a bare `is A` operand as a `constant_pattern`; a proven type alias supplies its type interpretation, while ordinary constant-pattern reads retain their value binding. `nameof` uses the value when one is in scope, and `X::` bypasses both values and nested types.
- C# lambda parameter defaults are reads in the enclosing scope, not extra parameter declarations; the parameter names bind only the lambda body.
- C# type parameters are not bound as names: `class Use<B>` or `void G<B>()` beside `using B = N.Second;` still resolves `B` uses to the alias. Name type parameters apart from aliases in the same file.
- C# binds a member of an enclosing type before a same-named alias in an expression: the type's own member, a `partial` part's, a non-private one inherited through project base classes (including namespace-qualified bases), a record positional parameter, or a primary-constructor parameter, and the enclosing types outward. `goToDefinition`, `findReferences`, and `buildSymbolGraphDetailed` share the lookup.
- Bare method calls select inherited overloads by accepted argument count, and ambiguous or inapplicable overloads stay unresolved with partial coverage. A field or property types a receiver through its declared project type, read in its declaring file; a method group or non-project receiver type leaves `a.Run()` `not_found` with partial coverage.
- Only project-declared bases are inspected for C# alias hiding. Members of external base types are not visible to Codegraph, so an alias named like one still binds; external or undeclared bases such as `Exception`, `EventArgs`, `IDisposable`, and `ControllerBase` do not make ordinary alias calls unproven.
- Unreadable project declarations, incomplete `partial` parts, and unmodeled interface-base chains remain `not_found` with partial coverage and no graph edge. Private or modifier-less base members, structs, enums, base-less classes, and project interface bases keep the alias.
- A `using N;`, `using T = N.Type;`, or `using X = N;` inside a namespace resolves nothing when a namespace enclosing the directive declares a namespace or non-generic type named like the first segment of its target (`A.N` for `namespace A { using N; }`). While a project C# file has no syntax tree the directive stays unresolved too, because that file could declare the nearer name.
- Its dependency edge and import node still follow the directive text, and a `using static` is not checked.
- A name that another `using` supplies stays unresolved when such a shadowed `using N;` may bring it in too, because the nearer namespace declares it or an unread file could, and a dotted name led by it (`B.Nested.Run()`, `B.Nested value;`) never falls back to a namespace `B`.
- An alias name follows C# identifier equality: `using @B = N.Second;` and `using B = N.Second;` both bind `B`, so a use spelled `B.Nested.Run()` or `@B.Nested.Run()` reaches the same target, with the same references and call edges.
- An alias whose target is unresolved (external or generic) still hides a same-named type that `using N;` imports, whichever spelling each side uses, where the alias is in scope: its namespace block, or the file for an alias before every namespace. An alias in a sibling or reopened namespace block does not, and a `using N;` in a nested block that C# reaches first still leaves the use unresolved.
- Of several aliases of one name in scope, the one in the nearest namespace block binds, whether it names a type or a namespace, and an unresolved alias in scope never falls back to a namespace of its name (`B.Nested.Run()` beside a namespace `B`).
- Go-to-definition, references, and member-call graph edges follow this; the detailed graph reads its type-use edges from a table of the file's aliases, so it records none for a name that two aliases share or whose alias sits in another block.
- A name qualified through a generic type (`N.Outer<int>.Inner`) is unresolved.
- Direct calls through type aliases, including lowercase aliases and keyword-verbatim aliases such as `@class` and `@this`, agree in `goToDefinition`, `findReferences`, and `buildSymbolGraphDetailed`. Same-named value parameters, locals, and in-scope type parameters hide the alias; leaving their scope restores its static calls. Generic constraints are not solved, so calls through type parameters stay unresolved with partial reference coverage and no call or alias-use edge.
- `using static N.T;` binds one file and imports accessible static members, constants, and nested types, not instance or extension members; a name two directives provide stays unresolved. It does not bind a type split across files (`partial`) or a nested owner type.
- `global using N;`, `global using A = N.T;`, and `global using static N.T;` apply to all indexed C# files with the same nearest `.csproj` directory (or index root without a project). They have compilation-unit precedence; nearer namespace declarations win, and a proved project boundary excludes nested-project declarations from global-alias shadowing. Ambiguous names stay unresolved with partial reference coverage. Global-using source edits and disk-cache reloads retain the same navigation, reference, and detailed-graph answers.
- Using-only edits refresh project-level facts and query-time global imports without re-extracting unchanged consumers. Disk snapshots and detailed-graph sidecars include the project Using facts in their identity. Each compilation shares its global namespace name index. Snapshot validation stat-checks unchanged project files rather than re-reading and parsing them.
- Literal, unconditional `<Using Include="N" />` items in the nearest `.csproj` and nearest ancestor `Directory.Build.props` supply the same global imports, with `Static` and `Alias` metadata in attributes or literal child elements. XML declarations, UTF-8 BOMs, entities, semicolon-separated includes/removals, and literal `Using Remove` items are supported, with props applied before project items. Conditional items, property/item expansion, imported targets, compile items, linked-file membership, and multiple projects in one directory are not evaluated. SDK implicit System usings remain external.
- Source global directives under `#if` are collected without evaluating preprocessor symbols; conditional compilation is not modeled. Namespace imports expose top-level types, not members of record bodies.
- A namespace alias declared under `#if`, `#elif`, or `#else` is not visible after `#endif`; preprocessor expansion is out of scope, so those uses stay `not_found` or `partial`.

## Kotlin

- `super`, `this`, and bare member calls inside an object expression (`object : Base(...) { ... }`) resolve through that object's own members and supertypes, then the enclosing type for names it lacks; the supertype list and constructor arguments belong to the enclosing type. `super.member()` follows the class supertype only, so an object over interfaces alone leaves it `not_found`, as a named class does.
- A bare call inside a lambda with a receiver (`delegate?.forward { close() }`) resolves through the enclosing owners, never the lambda's receiver.
- The native grammar is a pinned fork of `tree-sitter-kotlin-ng` with upstream parser fixes, including multi-dollar strings (`$$"..."`, whose `$${name}` and `$$name` templates are references and whose shorter runs of dollars are text) and collection literals (`[]`). No Kotlin form that the corpus checks leave unparsed is known.
- A parse error anywhere in a file makes the reference coverage of the names that scan it `partial`, but only an `ERROR` at the top of its tree makes the file incomplete for package lookups. Error recovery resumes at the next declaration, so a stray token costs the token, and an error inside a function, class, or lambda body recovers there and keeps the later declarations. An unterminated string takes the rest of the file as its text.
- Rare broken shapes, such as a deleted `)` or `}`, can recover fewer declarations than the previous grammar did, though most recover more. The scanner does not read the rest of a file as one token while recovering, so a stray `$` before a keyword-prefixed name with decimal digits above ASCII parses in milliseconds, and a class left open at the end of a file closes with a missing `}`.
- `super` calls inside an anonymous object body (`object : Base(...) { ... super.member() ... }`) do not resolve: go-to-definition returns `not_found`, the detailed graph records no call edge, and references to the base member omit them. The enclosing type is never read as the anonymous object's owner.
- Package and import lookups read each file's top-level names from its syntax tree. A function is declared under its own name, an extension or generic one included, never under its receiver type, and a name that two files declare stays unresolved. A file with an `ERROR` at the top of its tree is incomplete (see Same-package peers).
- A declaration the grammar misreads without an `ERROR` (one after `context(...)` receivers) is not a package name, so an import of it does not resolve to its file. A combining mark inside an identifier (an NFD spelling) is an `ERROR` at the top of the tree, so its file is incomplete and named imports from its package stay unresolved.
- Kotlin backticks do not change identifier identity: quoted and plain names match in package segments, imports, navigation, references, and graph edges, including Java imports of Kotlin classes. Stored source spelling and ranges stay unchanged.
- Declared and constructed receiver proofs treat quoted and plain value names as one binding, so a value named like a class does not become its companion receiver.
- `buildSymbolGraphDetailed` keeps imported type uses in `user_type` positions beside same-named value bindings. Expression aliases must survive positioned name lookup, including inherited-member lookup, before they create `uses` edges; type-only `goToDefinition` beside a value binding is not covered by this graph rule.
- Custom `codegraph grep --query` patterns must use `tree-sitter-kotlin-ng` node names: `identifier`, not `simple_identifier` or `type_identifier`.
- Explicit imports of default-package declarations and nested types can remain unresolved even when spelled plainly.
- `import pkg.*` considers top-level callables from every file in the package and picks an overload by argument count; a call two candidates accept stays unresolved.
- Wildcards import top-level package declarations, never class or companion members; same-named declarations in another package are not imported.
- Type-name receivers reach only companion-object and `object` members.
- Kotlin `user_type` names, including extension receiver types, parameter and local annotations, and generic type arguments, bypass same-named value bindings and factory functions, including through package wildcards and same-package peers. Expression reads still resolve to those parameters or locals; `goToDefinition`, `findReferences`, and `buildSymbolGraphDetailed` use the same type/value distinction.
- Kotlin class and function type parameters are type bindings, so `T` in a `user_type` position resolves to its parameter ahead of a same-named imported alias (`import lib.Widget as T`). A class-level type parameter is registered in the enclosing file scope, so a same-named alias used by another declaration in that file resolves to the parameter instead.
- A bare call inside a lambda passed where a function type has a receiver binds to the nearest receiver that declares the name, then the enclosing type: a `Builder.() -> Unit` parameter (also through a `typealias`, or a declared property type), `x.apply { }`, `x.run { }`, and `x.runCatching { }` on a typed receiver, and `with(x) { }`. A receiver that lacks the name hands the call outward.
- `let`, `also`, `forEach`, `map`, `withLock`, a bare `run { }` or `apply { }`, and the other plain-lambda standard functions listed in `src/indexer/kotlin-lambda-receiver.ts` (checked against kotlinc), and `(T) -> R` parameters, have no receiver. A call binds a method or invokable property of the receiver, never a same-named plain property beside it, as it does in a class body.
- A property answers a call through an implicit receiver (a lambda's or an extension body's) only when a call can invoke it. One that holds a function (a function type, a lambda, or a callable reference) is a candidate.
- A plain value (`val size: Int`, `val size = 5`, a constructor `val size: Int`) is no candidate: a bare call or `this.size()` binds an extension in scope on the receiver, else a bare call passes to the next receiver and the enclosing type and `this.size()` has no target.
- A property typed by an alias, a class, or an unknown type may declare `invoke`, so the call is unproven and no file-level function is bound in its place; so is a plain property while a class declares an `operator fun T.invoke` member extension.
- Bare and `this` calls inside Kotlin extension-function bodies and parameter defaults, and extension-property accessors, search the extension receiver before the enclosing class and file scope; `this@name` names that receiver. Receiver lookup searches visible member and extension functions, including same-package, explicitly imported, aliased, and star-imported extensions declared in another file; member functions win over extensions, and the most specific proven extension receiver wins within a scope.
- A type parameter with one explicit upper bound uses that bound for implicit member and extension lookup; several bounds, an unbounded parameter, and a function-type receiver stay unproven. An applicable extension outranks a same-named file-level function; an ambiguous extension set returns `not_found` with `partial` references rather than selecting that function.
- A lexical fallback inside an extension body or accessor must also be callable and accept the argument count. A file-level function wins over a same-named property; a function-valued extension property needs a proven matching receiver, and a non-invokable property never answers a call.
- An extension function needs that receiver's type: `Class<*>` accessors cannot bind an extension declared on `Set<Annotation>`. Unindexed receiver types can still match extensions through the same type-position binding or explicit imports of the same type; external subtype and generic-constraint inference remain unsupported.
- An implicit receiver with an external declared or constructed type can bind a unique project extension on exactly that type, including inside `intent.apply { applyExtras() }`. This assumes ordinary compiling Kotlin: no unseen external member shadows the extension (Kotlin diagnoses `EXTENSION_SHADOWED_BY_MEMBER` when one does). Exact project receiver declarations are checked before applying this assumption; conflicting candidates stay unproven. Same-named extensions on other types remain excluded; external subtyping and expression-type inference are not modeled.
- A trailing lambda supplies the final parameter. Member and extension overload selection excludes a candidate whose final parameter is proven not to accept a lambda, follows function-type aliases, and retains unknown external types or generic parameters conservatively. Argument count still does not rank same-arity function parameters.
- A receiver the index cannot search makes a bare call or `this.m()` that would bind to a type member `not_found` with `partial` references. A receiverless file-level function can still bind by name.
- Such receivers are the trailing lambda of a callee nothing proves (an external callee outside the lists below, including Ktor `application`, KotlinPoet `buildCodeBlock`, Gradle `Project` DSLs, and `DeepRecursiveFunction`), a project receiver with an unlisted external supertype (such as `AbstractList` or `Comparable<Path>`), Gradle's `Action` parameters (a SAM with a receiver), and `execute { }` or `submit { }` on a receiver not declared or constructed as a JDK executor.
- JVM package lookup does not follow Gradle dependency declarations across module boundaries. A receiver type in another Gradle module can therefore remain unresolved even when its package is star-imported, leaving enclosing member calls conservative; same-named factories do not block a type in a fully indexed, reachable package.
- Known external receivers have a name list (`src/indexer/kotlin-external-receivers.ts`: members and applicable extensions of the default imports and kotlinx.coroutines, checked against kotlinc): `launch`, `async`, `runBlocking`, `withContext`, `coroutineScope`, `supervisorScope`, `produce`, `flow`, `channelFlow`, `callbackFlow`, `buildList`, `buildMap`, `buildSet`, `buildString`, `sequence`, and `iterator` (imported from kotlinx.coroutines where it is not a default import), and a project supertype such as `java.util.ArrayList` or `Exception`.
- A name outside the list searches visible project extensions before the enclosing type; a name inside it is `not_found` and `partial`, and `Runnable { }`, `Callable { }`, and the other JDK SAM constructors have no receiver.
- An implicit receiver reaches only what Kotlin lets the call reach: a `private` member outside its class, a `protected` member from a class that does not derive from the owner (or on a receiver of a wider type), and an extension that is not imported or in the package pass the call outward. A nullable receiver skips non-null members but can call an extension declared for a nullable receiver; smart casts of a nullable `this` are not modeled.
- An `internal` member of another file is unproven because no module is modeled, and an extension on any receiver (`run`, `let`, `toString`) leaves a same-named member of the enclosing type unproven.
- A callee `goToDefinition` cannot name alone (same-arity overloads, an extension on an implicit receiver, constructors) takes the lambda's receiver from every same-named project declaration the call can reach with its argument count and a lambda parameter; they must agree on a receiver or none, else the call is unproven. `expect`/`actual` receiver types are not merged. Generic receivers without one explicit upper bound, type-alias receivers (`SD.ext()` for `typealias SD = Foo`), and function-type receivers (`(() -> Unit).ext()`) remain unproven.
- A lambda has no receiver where no function type or `fun interface` is declared for it: a returned value, an assignment's right side, a super-constructor argument, a default value, and a lambda converted to a Java interface (an annotated Kotlin `fun interface` is unproven).
- Inside such a lambda, `this.m()` names the closest lambda receiver, `this@callee.m()` or `this@label.m()` names the lambda passed to that callee or carrying that label, and `this@Owner.m()` names the enclosing named type, in `goToDefinition`, `findReferences`, and the detailed graph. A lambda with no receiver leaves `this` as the enclosing type, and a `this@label` that names no scope is `not_found`.

## Ruby

- `Constant = Struct.new(...)` is a class-kind symbol; runtime-computed class factories are not recognized.
- A nested `class Inner::Tool` in `module Outer` exports as `Outer::Inner::Tool` when the enclosing module declares `Inner`, else `Inner::Tool`; never a bare name.
- `require_relative "foo"` resolves from the requiring file's directory, never a root file; `require "foo"` binds a same-named project file before an npm workspace package.
- `load` and `autoload` are file dependencies like `require`.
- `attr_reader`, `attr_writer`, and `attr_accessor` with symbol or plain string arguments, directly in a class or module body, declare the methods `name` and `name=` at the argument token (`attr_accessor :name` declares both). A `def` of the same name after the call replaces the generated method, so it is not indexed; a `def` before the call is replaced by it for bare uses, `self.`, receiver calls, and detailed call edges (two plain `def`s without `attr_*` still stay unresolved on receiver calls).
- A bare name, or `self.name`, reaches a generated method only inside an instance method of its own class or module (including `def` inside ordinary blocks such as `class_eval` or `.each`). A sibling class, a singleton method, a class body, a `class << self` body, a nested class, a `Struct.new`, `Class.new`, `Module.new`, `Data.define`, or `instance_eval` block, and a later `class` body that reopens the class do not bind it.
- A constant receiver (`Acc.name`, `Acc.name = value`) is the class itself and reaches none of them, so it stays `not_found` (a module that extends itself or uses `module_function` to expose an `attr_*` through its constant is a limit). A singleton `def self.name` of the same name is the answer, through the constant and through `self` in a singleton method.
- A name that the method binds in a binding position before the use is a local and hides the method: the name of a parameter of the method, a block, or a lambda; a pattern binding (`case ... in`, `value => pattern`, `value in pattern`); a named regexp capture (`/(?<name>.)/ =~ text`); and the target of any assignment, `for`, or `rescue => name`.
- What a block or a lambda binds ends with it, so a use after it reaches the reader.
- `findReferences` at an accessor token lists the uses of both methods. `private`, `protected`, or `public` around an `attr_*` call (`private attr_reader :name`) keeps its members. An `attr_*` call under another modifier (`memoize attr_reader :name`), a splat argument, a block (`included do ... end`), or another call, `attr`, and `define_method` define none and are not indexed, so a bare name stays unresolved there.
- `receiver.name = value` (also `self.name = value` and a multiple-assignment target) calls the writer `name=`; every other use of `name` calls the reader. A compound assignment (`receiver.name += 1`, `||=`) calls both and resolves to the reader only, so the writer's references omit it.
- `ready?`, `save!`, and `name=` keep their suffix in declarations, calls, and references: `ready` and `ready?` are separate methods. The reference prefilter probes the identifier before the suffix, so a file that spells only `ready` is scanned and rejected by resolution, and a caller that never requires the declaring file keeps `partial` coverage for the suffixed name.
- A call through a local typed by a constructor with arguments or a qualified constant (`item = A::B.new(1)`), and a bare call in a class reopened in another file, stay unresolved, so the references of a method they might reach are `partial`.
- A class method reached through a constant (`Config.value = 1`) also stays in the references of the reader `value`.
- Local variables follow Ruby 3.3: a `def`, `class`, `module`, or `class << self` starts a scope that sees no outer local, and a block closes over the locals around it. A name the syntax binds as a local (assignment, multiple assignment, pattern, `rescue => e`, `for`, block or lambda parameter, named capture) before a use never names a method.
- Optional and keyword parameter defaults are expressions, not additional declarations: `def f(a, b = a)` reads the earlier parameter, and `def f(x = helper)` calls the method, in navigation, references, rename previews, and detailed call edges.
- Arrow-lambda parameters are not indexed as bindings. Where one shadows an enclosing local, go-to-definition stays `not_found`, and the enclosing local's references are partial and its rename preview is unsafe.
- A top-level local and a same-named top-level `def` keep separate reference and rename families for bare local reads and closures; a bare name inside a `def` without a nearer local reaches the method.
- Explicit calls (`total()`, `total(1)`, `self.total`) do not read same-named locals or parameters. Generated readers resolve explicit calls inside their declaring instance methods even beside such binders; unproven receivers keep partial coverage.
- Command-style operands (`total -1`, `total -x`, `total &mask`, `total *scale`, `total [1]`) read a local already bound at that position, including beside a generated reader. `goToDefinition`, `findReferences`, and rename previews include proven reads; unmodeled operand binders keep references partial and rename unsafe.
- Reassignments that the scope index splits into different bindings keep their existing `goToDefinition` targets, but `findReferences` is partial and rename previews are unsafe. Captured block assignments and named regex captures in the same local scope share that uncertainty; unrelated block parameters and sibling block-local variables do not.
- An explicit `self.total` call to a top-level `def` without a nominal owner stays unresolved, but its method references are partial and its rename preview is unsafe. A qualified call (`Box.total`) reaches the class's singleton method, never a same-named class-body local.
- A method nested in a module can be classified as top-level; an unresolved call through an untyped block parameter still makes its references partial and its rename preview unsafe.
- Literal symbols in same-owner visibility and method-definition statements name existing methods. In `alias_method :copy, :calculate` and `alias copy calculate`, only the source operand refers to `calculate`; the destination declares a new method, and a collision with an existing method makes that method's references partial and rename unsafe. Reference ranges exclude the symbol colon.
- Reflective calls without receiver proof, strings, interpolated names, symbol arrays and splatted method-name arguments remain unproven, with partial references and unsafe rename previews; aliases to a generated reader/writer pair also remain unproven.
- Module singleton methods (`def self.calculate` inside a module) list the qualified calls (`Tools.calculate`, `self.calculate`) and literal visibility symbols (`private_class_method :calculate`) that resolve to them, but their references stay partial and their rename preview unsafe: the index does not prove their full receiver-bound reference family. A bare class-body call does not select that class's same-named instance method instead of its proven singleton method.
- A call on another constant (`DontCall.new`, `Other.calc`) never reaches a method of the type around it. It resolves to that constant's own method, to one of a body reopening it, or to one of a superclass or mixin the file gives it (`extend Helpers`), never a sibling's or a subclass's; otherwise it is `not_found`. Among several same-named methods of the file, it takes the one that type name reaches.
- A constant's own method includes `def Foo.calc` and a `def` in `class << Foo` outside its body. Its references list those calls but not a call through a subclass (`Sub.calc`), which a rename preview therefore misses.
- A method defined on an object that is no constant (`def klass.calc`) or in a block that may run in another type (`Foo.singleton_class.class_eval do`) may be reached through any type name of the file; a call through an untyped local (`o.calc` after `def o.calc`) leaves its references partial. The detailed graph records no `calls` edge for a method defined on a constant from outside its body.
- A type name (`Example.calc`) reaches the type's class methods (`def self.calc`, a `def` in `class << self`) before an instance method of that name, and the last of them, as a later `def` replaces an earlier one.
- It reaches an instance method of a module, which `module_function` or `extend self` may hand to it, of a core type (`class Object`), or of a class that may answer the call with it; never one of another class, and never a top-level `def self.calc`, which belongs to the main object.
- A class may answer the call with an instance method when its superclass or mixin is not declared in the file (`class Current < ActiveSupport::CurrentAttributes`), when it shares levels (`method_missing`, `extend self`), or when its `class << self` body names the method (`delegate :collect?, to: :instance`).
- A call that runs in the type or program body before the later `def` reaches the earlier one. A class method that the file also defines from outside the body (`def self.calc` and `def Example.calc`) has partial references and an unsafe rename preview, as the call may reach either.
- Each `def` token names its own definition, so the references and rename preview of one definition never include another's token; the token of `def name=(value)` names that writer, never a reader `def name`. Go-to-definition on an operator method's own name (`def ==`) is `not_found`.
- When code runs between two same-level definitions of a method, in one body or in two bodies of the file that open the same class (`class Calc` twice), a call in a method or block body may reach either, so both have partial references and unsafe rename previews. A definition replaced before any code runs is never called, and a call resolves to its replacement, in a reopened body too.
- A body opened under a condition (`class Calc ... end if ready?`) is not part of the class, and a method that it or another body of the class redefines has partial references and an unsafe rename preview. Another file that reopens the class and redefines a method is not seen, so both definitions keep complete references and a safe rename preview that breaks.
- `self.calc` and typed receivers with two same-named definitions stay unresolved with partial references, the detailed graph records no `calls` edge for a redefined name, and a qualified call in another file is still listed among the references of every same-named method of the type.
- A `class << self` body runs with the class's singleton class as `self`: a bare call there reaches only a `def self.name` written inside it, so a call to the class's own singleton method is `not_found`.
- Where such a call, or a class-body call that its own type does not prove, may reach a top-level method or one of a superclass or mixin (including an instance method of a module the class extends), that method's references are partial and its rename preview is unsafe.
- `new` and `super` call `initialize` without naming it, so its references are partial and its rename preview is unsafe. `X.new` resolves only to a `def self.new` that `X` declares or inherits from a superclass in the file.
- A call on a fresh `X.new` (`X.new.run`, `item = X.new; item.run`) reaches an instance method of `X`, unless the file shows a `new` of `X`'s own or of a superclass (`def self.new`, a `def new` in `class << self`, `alias_method :new, :build`, `define_singleton_method(:new)`), which may return another object: then it stays unresolved and the method's references are partial. A `new` customised in another file or through an extended module is not seen.
- Other methods Ruby calls implicitly (`to_s`, `method_missing`, `respond_to_missing?`, `coerce`) are not covered: their references list only the calls that name them.
- A qualified call of an instance method that the module's own body hands to it (`module_function`, `module_function :calculate`, `extend self`), such as `Tools.calculate`, is a detailed-graph `calls` edge, including in parameter defaults, when the call is in the module's file.
- It records none where the module has a method of its own of that name (`def self.calculate`, `def Tools.calculate`) or makes it private (`private_class_method :calculate`), where another file opens the module, or for a call from another file, which resolves in `goToDefinition` without an edge.
- A bare name reaches a method of a class or module from that type, a top-level `def`, or a type that the file's superclasses and mixins relate to it: an ancestor, a descendant (a base calls a method its subclass declares), or another mixin of a type that includes both. A sibling class's or an unrelated type's method never binds it, and a method of the type around the use wins over a related type's.
- A bare name that is no local is a `calls` edge in the detailed graph where `self` has the method: an instance method from an instance method, a singleton method from a singleton method, a top-level `def` anywhere, and only a top-level `def` from another file. Names inside `instance_eval`, `Struct.new`, or `Class.new` blocks record no edge.
- Go-to-definition and references apply the same `self` rule in method bodies and in blocks that surely keep `self`: the block of a call on a value, or of `loop`, `tap`, and similar calls, whose method the file does not show to evaluate its block (`items.each { }`).
- A block of a call on a constant (`Builder.build do`), of a method the file shows to evaluate its block (one named `tap` or `loop` included), or of another receiverless call leaves `self` unknown, and there they still resolve the enclosing type's method.
- The `self` rule applies only in a class that its file shows whole: the file declares the class and every superclass and mixin it names, and no other indexed Ruby file opens any of them. A module never qualifies, as any file may hand a module its own methods (`Tools.extend(Tools)`); without the rule, a call resolves to the type's closest same-named method, as before.
- Nor does the rule apply where the file shows the class, or a superclass or mixin it declares, sharing levels: `extend self` or `module_function`; a mixin of the type's own name, of a module that shares, or of one the file does not declare (`Tools.singleton_class.include(Tools)`, `Tools.send(:extend, Tools)`, `extend extension`); a mixin call on a receiver the file does not name (`m.extend(m)`); or a `method_missing`.
- A mixin call through a dynamic method name (`send(name, Tools)`), and code in another file that neither opens the class nor declares its heritage (`Proxy.extend(Delegator)`), are not seen.
- A rename preview of a reader (`def total`) is unsafe while a compound assignment (`item.total += 1`) calls the writer too; an `attr_accessor` rename stays unsafe, as its symbol declaration cannot be edited as text. The references of a writer omit those sites, so a writer rename preview does not see them.
- Methods of a type that a block builds (`Base = Struct.new(:a) do ... end`, `Class.new`, `Module.new`) belong to the constant: a subclass, an includer, or the block itself reaches them by bare name, and an unrelated class never does. The references of such a class method (`def self.macro`) omit its bare calls in a subclass body, which go-to-definition resolves.
- A `def object.name` whose receiver is neither `self` nor the enclosing constant runs on another object, so a bare call inside it records no edge.
- A bare call of a module's method records an edge only from a type that names the module as a mixin or a superclass chain in its own file, or from a top-level `def` of a file that includes the module at the top level; a top-level `def` of another file is reachable from anywhere. Go-to-definition still answers the module's method for a class, or a top-level `def`, that does not include it.
- A bare method name used as a call receiver (`lines.sum`, `items.each { }`) is a call of that method.
- A call that depends on `self` (a bare name, `self.x`) inside the block of a receiverless call that takes no parameters and whose method the file does not show to yield (`mock_app do ... end`, `get("/") { }`) records no edge, as the block may run with another `self`; a call on a constant, a local, or another call (`Tool.make`, `Widget.new`) is still recorded.
- A method of the same file that yields, or takes a `&block` it does not hand to `instance_eval`, `class_eval`, `define_method`, or a type constructor (`Class.new(&block)`), keeps `self`.

## Rust

- Bare calls and value uses skip a same-named Rust module, enum, trait, or record struct to reach a function or constant; a namespace qualifier (`inner::K`) keeps the module. Tuple and unit structs stay in the value namespace, so they do not share a name with a function. A tuple-struct pattern names its type rather than declaring a local of that name.
- A bare record-literal type name and a bare function return type skip same-named value bindings. References and rename previews include these type uses. A qualified literal such as `std::ops::Range { .. }` can still bind a same-named local function and appear in that function's complete references.
- A bare return type that names a function or enclosing type parameter stays unresolved rather than binding a same-named outer type. Other type-parameter uses can still bind that outer type, including parameter annotations, so their references and rename previews can be incorrect.
- Other type positions (parameter, field, `let` and closure annotations, and generic arguments) can still bind a same-named function, as before, and the generic-return guard covers only `function_item` returns, not trait-method signatures.
- A qualified struct pattern in a `let` declaration can resolve its path to itself rather than its type or enum variant, so that declaration's references can omit the pattern.
- A same-named local or parameter can prevent an unqualified namespace-import receiver from resolving; explicit `crate::`, `self::`, and `super::` roots do not use that local value.
- A module qualifier used before its `mod` declaration can be omitted from references even when coverage reports `complete`. A same-named local or parameter can leave the qualifier unresolved as well.
- Alias use bindings are not indexed: bare aliases and `-> Alias` can stay unresolved and be omitted from references. Type parameters lack lexical scopes, `type_identifier` also represents const-generic values, and qualified types inside raw `macro_rules!` repetitions can incorrectly capture a same-named alias if aliases are registered.
- A direct `crate::function()` records a detailed call edge when its crate root and the root function in that file are proven. Rust module declarations are not indexed semantic symbols, so `previewRename` cannot target them.
- `macro_rules!` definitions are function-kind symbols; macro invocations resolve to them.
- A trait method and its impl are separate same-name symbols, so a name-only lookup can be ambiguous.
- Visibility is per-file with no crate lattice, so a sibling can resolve a `pub(super)` item rustc would reject.
- `#[path]` targets must stay within `--root`; a missing target never falls back to a conventional sibling.
- `#[path]` owners come from the module tree reachable from Cargo crate roots; a `[workspace]`-only `Cargo.toml` adds none.
- `super` is suppressed when two reachable modules share a `#[path]` target but disagree on the parent; files with no reachable declarer or a truncated tree use directory scanning.
- Calls inside standard expression macros (`println!("{}", greet())`, `assert!`, `vec!`) are call edges; member or path calls in macro arguments are `not_found`.
- `macro_rules!` bodies and custom macro input are raw tokens, so `name(...)` there is not a call site.
- A comment between a name and its arguments inside macro arguments has no graph edge.

## Swift

- `init`, `deinit`, and `subscript` are chunks, not symbols; protocol `associatedtype`, `macro`, and `operator` are.
- Enum shorthand (`.case`, `case let .case(x)`) resolves when its type is written or implied by `self`/`Self`: annotations, resolved call arguments, `return` and single-expression bodies with a written type (also `Type?`, except `.none`/`.some`), assignments to `self` or a typed local, switches over `self`, a typed value, or a tuple of them, and equality comparisons against a declared-type value.
- A leading-dot static member (an `OptionSet` constant, a static function or variable, also one declared in an extension) resolves from the same contexts, plus array literals of a declared type; argument labels choose among same-named static functions, and a generic written type (`Box<Int>`) names its nominal type. Without a proven context, only a static member that a bare lookup finds stays the answer.
- Inherited static or class members reached through leading-dot shorthand (`.make()` on a `Derived` context), closure results, external types, initializer arguments, and comparisons with indexed custom equality operators stay unresolved with partial references.
- Swift argument counts follow the labels: a default before a required parameter, a `...` variadic, and a trailing closure are each counted once, and calls inside a closure body never count toward the call around it. A trailing closure counts with its call after `await` and in `let x = f(a: 1) { }`, and the explicit argument labels before it still select among competing overloads.
- A parameter list the grammar recovered with an error (for example `= #_sourceLocation`) has no arity or labels, so its callable is never rejected and overloads of it stay ambiguous.
- A subscript (`items[0]`) reads a value and never produces a call edge, and a receiver spelled like the member it names (`lock.lock()`) is a value, not a call of the receiver variable.
- Swift calls distinguish external argument labels, including `_`, without ranking argument types. Nested type construction follows its proven owner; protocol defaults apply to conformers unless a concrete member wins, and protocol requirements remain the target through a protocol-typed receiver.
- A concrete member hides the protocol requirement, protocol-extension default, or base-class member it overrides when the inherited parameter is spelled with an associated type, `Self`, or a generic parameter (`put(_ i: Int)` for `put(_ i: Item)`, `same(as other: V)` for `Self`, `add(_ x: Int)` for `Base<T>`).
- A parameter type that is none of those stays a separate overload, so a call both accept by count and labels stays unresolved. A keyword in a declaration header is not a use of the declared name: go-to-definition on `func` names that method, not a same-named property.
- A lone same-name Swift member or function stays the target of a call whose argument count or labels do not fit, so `analyzeImpactFromDiff` still reports a changed signature or label rename. The nearest type that declares the name decides, so a member inherited from a base class stays the target too, through `self`, an implicit receiver, a typed value, a subclass instance, or `super` (which keeps a lone target whose labels are wrong, not one whose argument count is).
- Overloads at that level compete: a wrong label rejects a candidate only then. When the labels fit none of them, the one overload whose argument count fits is chosen, and the call stays unresolved when the count does not single one out.
- A Swift `case`, `catch`, `for`, tuple, `if`/`guard`/`while` condition, or closure binding is a local the scope model does not declare. A bare read it may bind, in a type that has both a property and a method of that name, stays unresolved instead of preferring the property.
- A leading-dot call resolves to a static function or a function-valued variable, never to a variable that holds a value, and a call edge to a property is recorded only for an enum case, a function type, or a closure initializer.
- Rename previews stay unsafe when a Swift method may be linked to a project protocol requirement or default; unrelated same-named nonconformers are not merged.
- A Swift protocol requirement is a member of its protocol, never a module-level name. A rename preview of a property requirement includes the witness of every conformer the clauses prove (a type, its extensions, refining protocols, class bases) with its uses. Renaming a witness alone is unsafe. A protocol the project does not declare (`Identifiable.id`) is not linked.
- That rename preview is unsafe when a witness is unproven: a conditional or typealias conformance, an inherited, overridden, enum-case, or nested witness, or a witness another protocol's requirement also needs.
- A member used inside an extension sees what its type inherits and, for `extension P where Self: Q`, the members of `Q` (a protocol, a refined protocol, a class, or each protocol of a composition `Q & R`); a generic parameter constrained to a protocol (`T: Q`, `T.Member`) names no member.
- A Swift variadic parameter (`xs: Item...`) holds an array of its type, so a member after it (`xs.count`, `xs.reversed()`) names no member of `Item`, and the references of that member stay partial. A parameter written with the type alone still does.
- A Swift protocol-typed receiver resolves a requirement only when its type is written as the protocol alone. A receiver typed `any Named`, `some Named`, `Named?`, or as a generic parameter constrained to `Named` names no member, and the requirement's references stay partial.
- A Swift name after a dot selects a member of its receiver, and is never a use of a parameter, local variable, or function of the same spelling: `self.title = title` reads the parameter once, and renaming the parameter leaves `self.title` alone.
- A `private` member is accessible in its enclosing type and same-file extensions, while `fileprivate` is visible throughout its file. Neither is visible from another file, so `private` and `fileprivate` extension members stay out of owners in other files.
- A `where` extension shares members only with extensions of the same type whose constraint identifier tokens match (plain or backtick-quoted); literal tokens keep their exact spelling. Logically equivalent constraints are not inferred.
- An unproven nominal receiver does not gain constrained extension members.
- Quoted and plain spellings of a Swift identifier share case-sensitive identity in imports, same-directory peers, constrained extensions, receiver members, references, and detailed call graphs. Swift keywords in declarations or bare expressions need backticks; after `.`, member keywords such as `class` and `default` generally do not ([Swift book: Lexical Structure](https://docs.swift.org/swift-book/documentation/the-swift-programming-language/lexicalstructure/)). Symbol spelling and source ranges are unchanged.

## Zig

- Only `pub` file-scope declarations are exports (`export` alone is C ABI visibility); `@import("api.zig")` resolves relative to the importing file.
- A sibling member is reached as `Self.helper()`, `@This().helper()`, or an instance; bare `helper()` has no edge and is `not_found`.
- `Self.helper(s)` (member called through its type with an explicit receiver) has no graph edge even when go-to-definition resolves it.

## HTML, Astro, and Handlebars

- HTML, Astro, and Handlebars walk embedded attributes, inline `<script>`, and inline `<style>`; other document formats opt out of specific forms.
- HTML extraction ignores comments and `<pre>`/`<code>` blocks; `<!--` or `>` inside quoted values or script strings never hides later edges.
- HTML edges come from `href` on `link` and `a`, `src` on `script` and `img`, and media-element sources.
- Astro: a scoped `<style>` block's `@import` and `url()` become edges.
- Handlebars adds `{{> partial}}` and `{{#> partial}}` references; interpolated paths such as `href="{{dynamicPath}}"` are ignored.

## Markdown, MDX, AsciiDoc, and reStructuredText

- These formats, Astro, and Handlebars are graph-first: links plus format-specific includes, with no semantic chunking, symbols, navigation, references, call hierarchy, or native-addon parity.
- Markdown, MDX, and AsciiDoc skip raw `img` and `source` srcset (their image syntax is deliberately not an edge); `<source src>` stays an edge.
- AsciiDoc reads `include::`, `xref`, `link`, and anchors, and skips `ifdef`/`ifndef`/`ifeval` regions without evaluating attributes (unterminated regions stay visible).
- reStructuredText reads `include`, `literalinclude`, `toctree`, and `:doc:`, runs no HTML pass, and skips wildcard `toctree` entries; `:ref:` and `:term:` are not extracted.
- `codegraph links` and `checkMarkdownLinks()` validate Markdown sources only; images, MDX, other formats, and custom anchors are not validated.

## CSS and Less

- CSS and Less have no symbols by design.
- Imports resolve against stylesheet extensions only, including Sass partials (a source specifier may bind a partial; a document `url()` may not).
- Graph-only CSS handles media-qualified imports, Less option-qualified imports, and CSS Modules `composes ... from` and `@value ... from`.

## SCSS

### Modules

- Symbols: `@mixin` and `@function` (function kind); `$variables`, placeholders, class and id selectors (variable kind). Navigation, references, and rename cover same-file names and Sass module members.
- `@use` namespaces (default, `as`, `as *`), `@forward` (`as prefix-*`, `show`, `hide`), and `@import` are modeled; `sass:` modules stay external.
- `-` and `_` are equal in variable, mixin, and function names; namespaces and placeholders compare as written; `-`/`_`-prefixed names are private under `@use` and `@forward`.
- `@import` shares the importer's scope with no privacy; import order is not modeled, and conflicting definitions stay unresolved.
- A directory loads `_index.scss` or `index.scss`; `@import` prefers import-only files, then ordinary files, then directories; `@use` never loads import-only files.
- Two siblings in one `@import` tier stay unresolved (`partial`); plain CSS imports are not loads.
- A warm build does not re-resolve `@use "c.min.scss"` when the dotted partial `_c.min.scss` is added or restored; a cold build binds it.
- On a case-insensitive volume, a warm build does not re-resolve a URL that differs from an added partial's name only by letter case (`@use "Tokens"` for `_tokens.scss`); a cold build binds it.
- An `@import` inside a rule or at-rule block is `not_found` for its names and `partial` for the imported file.

### Scope

- Assignments that may reach an imported variable (several matching imports, an unresolved import, `@use ... as *` with a top-level or `!global` assignment) stay `partial`.
- A call before its mixin or function is plain CSS; a call in a body or default is deferred, `partial` if declared later.
- Two files declaring one placeholder leave the use unresolved (`partial`); a placeholder in a compound selector (`.a %ph .b`) cannot start navigation.
- A namespace click (`b` in `b.$brand`) and a covering scoped callable with no indexed symbol are `not_found`.

### Coverage and rename

- References are `partial` for an unreadable file, an unresolved `@use`/`@forward`/`@import` URL, a Vue or Svelte style block that may load the module, or a name declared twice.
- Interpolated placeholders and `@extend` names (`%btn#{$suffix}`) are not static references: `partial` coverage, unsafe rename.
- Dynamic lookups (`meta.load-css`, `get-function`, `call`, `function-exists`, `variable-exists`, bare or via `sass:meta`) make references `partial` and rename unsafe; an earlier user function of that name owns the call.
- `@use` inside an Astro `<style>` block has no graph edge, so that consumer is not read or reported.
- A block local whose name differs only in `-`/`_` spelling hides the member: go-to-definition is `not_found`, references are `partial` (`name_equivalence_unavailable`).
- Rename preview edits only the member name, not the namespace or forward prefix.
- It reports `name_collision`, `shadowing` (a local captures a bare same-kind use), and `invalid_identifier` (a new `-`/`_` prefix hides it).

## Vue and Svelte

- The native addon has no Vue or Svelte grammar (matrix: `Partial`); script, template, and style blocks use the JS/TS, HTML, and CSS-family grammars.
- A malformed document stops block parsing at the first unmatched opening tag.
- Svelte call hierarchy covers inline scripts only.

## SQL

### Navigation

- Not a full database analyzer: statement chunks and table, view, index, and routine symbols.
- A file is SQL when the language registry says so: `.sql`, `.ddl`, `.pgsql`, `.mysql`, or a suffix that `languages.extensions` maps to `sql`. Navigation, rename, review context, `explain`, artifacts, `graph`, and duplicate detection treat all of them alike.
- An exact object name wins; an unqualified basename resolves only when exactly one definition carries it; no schema is inferred.
- Schema-qualified names and `alias.column`/`table.column` resolve to table and view definitions; column definitions are `not_found`.
- A qualifier naming a routine in `FROM` belongs to that routine, never a same-named table.
- A routine and a relation sharing one alias give `not_found` and `partial` (`strategy_unavailable`).
- Impact is object-level: a changed `CREATE TABLE` reaches readers, a changed routine reaches callers, unmappable statements give `fileLevelChange`.
- Application-code strings link to SQL objects only through SQL-shaped literals in the review-context bridge.

### Routines

- Calls and `DROP`/`ALTER`/`COMMENT ON`/`GRANT` naming a routine are references; rename edits qualified names, bare ones are unsafe.
- Calls resolve only to indexed `CREATE FUNCTION`/`PROCEDURE`; built-ins resolve only if defined; missing explicit routine syntax is `not_found`.
- Not calls: columns, tables, strings, comments, quoted names, alias lists, T-SQL hints, `INSERT`/`COPY` targets, PL/pgSQL `EXECUTE`.
- `CAST(... AS type)` and `ON CONFLICT`/`OVER`/`FILTER` are not calls; T-SQL computed columns (`column AS routine(args)`) are.
- A routine name carried by two definitions is `not_found` and `partial`; overloads are not ranked.
- Not indexed: `CREATE OR ALTER`, `DEFINER`, temporary functions; dynamic SQL is scanned only for calls in the building expression.

### Scanning limits

- Lexing follows PostgreSQL and SQL Server, so MySQL backslash escapes, `[...]` list literals, and spaced subscripts (`arr [1]`) can be misread.
- A prepared-statement `EXECUTE name`, `INSERT` without `INTO`, and an unaliased `call`/`exec` column can also be misread.
- Routine ranges follow bare `BEGIN`/`CASE`; `END IF`/`LOOP`/`WHILE`/`REPEAT`/`FOR` close nothing; `GO` ends a batch.
- A nested procedural `CASE` with an `IF` inside a `BEGIN` truncates the routine range.
- A MySQL body without `BEGIN` is matched by nesting depth, so it can overrun and scans slowly.

## Terraform

- Every `.tf` file in a directory shares one module namespace; `.terraform/` directories are not discovered.
- A local module `source` (`./`, `../`, or absolute in the root) depends on every `.tf` file there; remote sources stay external.
- Rename: same-kind names in a module collide (`name_collision`); meta-argument names such as `source` give `invalid_identifier`; a `check` data-source name is `shadowing`.
- References are `partial` for a name declared twice, an unreadable file, a whole-module value (`value = module.net`), indexes that do not fit `count`/`for_each`, and addresses in `import`, `moved`, `removed`.
- Not references: `for`, template `for`, `dynamic` iterators; `count`, `each`, `self`, `path`, `terraform` values; a `check` block's data sources.
- Not supported: unquoted block labels, provider configurations and aliases, `ephemeral` resources, `terraform_remote_state` and remote module outputs, `.tf.json`, `.tfvars`, `.tftest.hcl`, `.tofu`.

## Project file discovery coverage

Name extraction: Yes = from metadata; Partial = project file detected, name falls back to the directory or filename; No = not detected. File discovery and monorepo boundaries are separate checks.

| Ecosystem       | Project files                                                                                                                                                                                                            | Name extraction                                                                                                  |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| Node.js         | `package.json`, `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lockb`, `tsconfig.json`, `jsconfig.json`, `pnpm-workspace.yaml`, `lerna.json`, `nx.json`, `turbo.json`                                          | Yes for `package.json`, `lerna.json`, `nx.json`, and `turbo.json`; other configs fall back to the directory name |
| Python          | `pyproject.toml`, `requirements.txt`, `requirements.in`, `Pipfile`, `Pipfile.lock`, `poetry.lock`, `setup.py`, `setup.cfg`                                                                                               | Yes for `pyproject.toml`, `setup.cfg`, and `setup.py`                                                            |
| Go              | `go.mod`, `go.sum`, `go.work`                                                                                                                                                                                            | Yes for `go.mod`                                                                                                 |
| Rust            | `Cargo.toml`, `Cargo.lock`, `rust-toolchain`, `rust-toolchain.toml`                                                                                                                                                      | Yes for `Cargo.toml`                                                                                             |
| Java and Kotlin | `pom.xml`, `mvnw`, `build.gradle`, `build.gradle.kts`, `settings.gradle`, `settings.gradle.kts`, `gradle.properties`, `gradlew`                                                                                          | Yes for `pom.xml`, `settings.gradle`, `settings.gradle.kts`, and `gradle.properties`                             |
| .NET            | `*.csproj`, `*.fsproj`, `*.vbproj`, `*.sln`, `Directory.Build.props`, `Directory.Build.targets`, `global.json`                                                                                                           | Yes for `*.csproj`, `*.fsproj`, and `*.vbproj`; Partial for `*.sln` (filename) and the shared config files       |
| Ruby            | `Gemfile`, `Gemfile.lock`, `*.gemspec`                                                                                                                                                                                   | Yes for `*.gemspec`; Partial for `Gemfile`                                                                       |
| PHP             | `composer.json`, `composer.lock`                                                                                                                                                                                         | Yes for `composer.json`                                                                                          |
| Swift           | `Package.swift`, `Package.resolved`, `*.xcodeproj`, `*.xcworkspace`                                                                                                                                                      | Yes for `Package.swift`                                                                                          |
| C and C++       | `CMakeLists.txt`, `CMakePresets.json`, `CMakeUserPresets.json`, `Makefile`, `makefile`, `GNUmakefile`, `configure.ac`, `configure.in`, `meson.build`, `meson_options.txt`, `conanfile.txt`, `conanfile.py`, `vcpkg.json` | Yes for `vcpkg.json`; Partial for directory fallback cases                                                       |
| IDE             | `.idea`                                                                                                                                                                                                                  | Partial via directory fallback                                                                                   |

- Default discovery ignores common dependency and build trees (`node_modules/`, `.git/`, `dist/`, `build/`, `target/`, virtualenvs, `vendor/bundle/`, `.build/`, `Pods/`); bare `vendor/`, `env/`, `bin/`, and `obj/` stay discoverable. See [project config](./cli.md#project-config).

- Project file traversal stops at the nearest manifest boundary, so scoped scans do not inherit unrelated parent projects.
- `inspect` and `unresolved` use supported dependency manifests to suppress declared third-party packages.

## C/C++ resolution hints

Configure repo-local include roots with `graph.resolutionHints` (`codegraph.config.json`) or `--resolution-hint`; hints are root-confined and improve candidate-test linkage.

A quoted `#include` resolves against the including file's directory first, so `#include "lib.h"` binds to first-party siblings without configuration.
Angle includes (`#include <lib.h>`) stay external unless `graph.resolutionHints` reach a first-party file; C and C++ share this order for edges, navigation, and references.
