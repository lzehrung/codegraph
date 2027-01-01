# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

GitHub Releases remain the certified publish record. This file summarizes every change, including documentation and internal work, so the repository itself has a readable history.

## [Unreleased]

## [3.19.1] - 2027-01-01

### Fixed

- An older version of Codegraph keeps working after a newer one is published. Codegraph 3.18.0 and 3.18.1 accept any later native addon, so a new installation of them now gets one that does not fit and fails with "The installed native addon does not match this version of Codegraph". From this version on, each release installs exactly the addon it was built with. If you see this error, install the latest version.
- In Swift, renaming a variable, function or type no longer changes an argument label of the same name: with `func area(size s: Int)`, renaming a variable `size` left the callers of `area` broken. Rename previews in Swift and C++ also warn about names that the language itself looks for, such as `wrappedValue`, `callAsFunction`, or `begin` in C++.
- Swift and PHP rename previews no longer mark a method safe to rename on its own when it overrides or implements a same-named method in the project. PHP references are also marked incomplete when a string may name the function, method, or class at runtime, so the rename preview does not silently leave it behind.
- Renaming an SCSS selector such as `.card` or `#panel` no longer looks safe when Codegraph cannot check its uses in HTML, templates, or scripts. Reference lists mark these selectors as partial, and the rename preview tells you where to check for uses by hand, including CSS Modules composition rules.
- Zig assignments now refer to the original variable instead of creating a new symbol. For example, renaming `total` also changes `total += 2` and the assignment target in `const first, total = pair()`, but not a field key such as `.total`. Repeated or commented import aliases keep their references, and `_ = @import("api.zig").name` refers to the imported `name`. Rename previews keep proven method calls such as `self.area()` with `self: *const Self`, but warn when a selector's owner is unclear or different containers in one file declare the same name.

### Security

- `codegraph file`, `codegraph explore` and the MCP tools `get_file` and `explore` no longer show what a `.tfvars`, `.tfvars.json` or `.tfstate` file contains when you ask for exactly that file. They can hold passwords. To see the values, pass `--allow-sensitive` (`allowSensitive: true`), as for `.env` files. The list of names that is shown for a `.env` file no longer contains the last line of a key that is written over several lines.

### Internal

- The Rust rules for C and C++ now say which reference lists are complete and which renames are safe, and list every `#include`. They stay switched off, so answers for C and C++ files do not change. With these rules the symbol graph no longer has an import node for every name that an `#include` brings; calls and dependencies between files are still in it.
- The Rust rules for C and C++ now follow values: what a function returns, what `std::vector`, `std::unique_ptr` and other standard types hold, which overload a call runs, and what a C++20 module exports. They stay switched off, so answers for C and C++ files do not change. The checker that compares these answers with Clang no longer counts a name as wrong if only a macro declares it.
- Bundle PostgreSQL and PL/pgSQL parsers in the native addon for future SQL navigation work. The existing SQL parser and its answers are unchanged.
- Review ledgers now replay up to 3,000 changed answers per project by default, preserving rare kinds where the limit allows. Reports distinguish replayed answers from changes counted only in snapshots. Long replays log progress and give up their shared machine lock between turns so queued timing runs can proceed.
- The Rust rules for Ruby now follow the elements of lists and the methods that library words make, call a list of references complete when every written use is accounted for, and offer a rename as safe when nothing else depends on the name. Templates such as `.erb` and files such as `Rakefile` are listed with them. They stay switched off, so answers for Ruby files do not change.
- The answer checkers for C and C++, Ruby, SQL and Terraform now score the build that is named. A build of a checkout was taken for the last release, because only `index.js` was compared, and that file is equal in both.
- Added an independent checker that compares go-to-definition, reference lists, and rename previews with Dart Sass and CSS Modules.
- With `CODEGRAPH_RUST_SQL=1`, the Rust engine now reads the bodies of SQL and PL/pgSQL functions and of `DO` blocks: parameters, variables, records, cursors, `NEW` and `OLD`. It also follows the columns of a view to the tables behind it, across files. Lists of references can be complete, and a rename is safe for what ends with its statement or function: an alias, a query in `WITH`, a variable. Tables, columns, functions and parameters are not safe to rename, because a database that has run the file keeps the old name.
- Repaired the SQL answer checker: a rename of a name that is also a word of SQL, such as `name` or `key`, no longer looks unsafe. A rename that touches a place the database has not explained counts as undecided.
- Prepared the Rust engine for SQL. It follows migrations in the order of their numbers, so a name means the table, column, index or function that has it when the file runs, also after a rename or a drop. It reads `FROM`, `WITH`, aliases and the columns of a query. SQL files are still read by the existing rules unless a developer sets `CODEGRAPH_RUST_SQL=1`.
- Added a Swift compiler checker for go-to-definition, reference lists, call edges, and applied rename previews.
- Repaired the Terraform answer checker: a project whose providers are configured elsewhere no longer makes every rename look unsafe. Terraform then reports one error that names another resource each time.
- With `CODEGRAPH_RUST_TERRAFORM=1`, the Rust engine now gives complete lists of references and safe renames for Terraform. It reads only the keys of `.tfvars`, `.tfvars.json` and `terragrunt.hcl` files, so a word inside a value no longer counts as a use, and no value is stored.
- Prepared the Rust engine for Terraform: it finds variables, locals, outputs, module calls, resources, data sources and the variables of `for` and `dynamic`. These files are still read by the existing rules unless a developer sets `CODEGRAPH_RUST_TERRAFORM=1`; with the switch set, no list of references is complete and no rename is safe.
- Added a Zig checker for Codegraph's go-to-definition, reference lists, and rename previews, using the Zig compiler and Zig Language Server as independent evidence.
- Corrected the Zig answer checker's treatment of fields and tags named like primitive types or values, so these names are checked against their declarations.
- With `CODEGRAPH_RUST_ZIG=1`, Zig reference lists can now be complete and a rename can be marked safe. For example, renaming `run` in `const start = @import("lib.zig").run;` changes the selector, not the alias. A selector on an unknown receiver or a field read through reflection can still make the list partial. The default reader is unchanged.

## [3.19.0] - 2026-12-31

### Changed

- Go-to-definition, references and rename previews in Kotlin are more often certain. A project object used inside a class with a library superclass, such as `Users.email` in a database class, is now a certain answer instead of a low-confidence suggestion. A call such as `source.skip(8)` finds a function that takes a `Long`, and `send(5)` one that takes a `Byte`.
- `.tfvars`, `.tfvars.json` and `terragrunt.hcl` files are now part of the index. References of a Terraform variable are `partial` and name these files when they hold its name. `codegraph search` finds these files by path only. It neither stores nor shows their text, because the values can be secrets. Codegraph does not open files that `.gitignore` excludes. If such a file is in the folder of a variable, a rename of the variable is not safe, and the preview names the file so that you can check it.

### Fixed

- If Codegraph cannot read a Java or Kotlin file, names that this file can declare are no longer reported as external. For example, `import store.Repo` counted as a library import when `store/Repo.java` could not be read. In Kotlin, a missing `actual` declaration no longer makes the one of another platform a certain answer; it is a low-confidence suggestion.
- `codegraph rename-preview` could call a Ruby rename safe although it breaks the program. This happened when a child class defines the same method again, when a parent class calls a method that each child defines, and when `private_constant :LIMIT` still names the old constant. The preview now says that these renames are not safe. It also refuses to rename a method of a class whose parent comes from a gem, because the gem may call it.
- References of a Terraform resource, data source or module now include `resource.aws_vpc.main` and `depends_on = ["aws_vpc.main"]`. These uses were missing, although the list was called complete.
- `codegraph rename-preview` could call a Terraform rename safe although it causes damage. Terraform finds what it created by its name, so after the rename of a resource or a module it deletes the old one, such as a database, and creates a new one. The preview now says `safe: false` with the conflict `recreates_resource`, and names both addresses for the `moved` block that prevents this. A rename is also no longer safe when a `.tfvars`, `.tfvars.json` or `terragrunt.hcl` file sets the variable. The preview still does not look for the name in scripts, workflows or tests.

### Internal

- Prepared the Rust engine for C, C++ and Ruby. Their rules are not written yet, so these files are still read by the existing rules unless a developer sets `CODEGRAPH_RUST_CPP=1` or `CODEGRAPH_RUST_RUBY=1`; with a switch set, names in these files have no answers.
- The Rust engine can read the names of C and C++ files: scopes, includes, macros, types, members, namespaces and `using`. The rules stay off until reference lists and renames are done.
- Separate shared and language-specific declaration properties without increasing index memory per declaration. The next index build refreshes cached declarations; navigation answers stay the same.
- Keep completed review timings when Node on Windows prints its result and then fails with the known libuv shutdown assertion. Missing results and other child failures still stop the review.
- Added a checker for Ruby that compares Codegraph's go-to-definition, reference lists, and rename previews with what the Ruby parser and a running Ruby say about the same names.
- The Rust rules for Ruby now find the method that a call on `self` or on a class means, through base classes, modules and test groups. They stay switched off, so answers for Ruby files do not change.
- The Rust rules for Ruby now read variables, modules and constants. They stay switched off, so answers for Ruby files do not change.
- The Rust rules for Ruby now know of what class a value is, and what a keyword or a symbol in a call names. What other code changes in a class or an object is only a likely answer. The rules stay switched off, so answers for Ruby files do not change.
- The Rust rules for Ruby now say on which files a file depends: those that it requires, and those with what its names mean. They stay switched off, so answers for Ruby files do not change.
- Added a checker for SQL that compares Codegraph's go-to-definition, reference lists, and rename previews with what PostgreSQL and SQLite say about the same names.
- Repaired the SQL answer checker: aggregates, renames in `DO` blocks, columns that take the name of an alias, and variables whose names begin alike. Temporary schemas and needless quotes no longer make a rename look unsafe.
- Added a checker for Terraform that compares Codegraph's go-to-definition, reference lists, and rename previews with what Terraform itself says about the same names.

## [3.18.1] - 2026-12-31

### Fixed

- In C#, `rename-preview` could call a rename safe that leaves out a call, so that the code no longer compiles. This happened to a method `Fill` if a class inside or below its own has a field, a property or a type of the same name: nobody can call those, so `Fill(1)` there runs the method, but Codegraph said that it is declared outside the project. It now suggests the method for such a call, as a likely definition (`confidence: "low"`). The list of its references is partial, its rename is not safe, and the call graph has no edge for the call. `Fill<int>(1)` beside a nearer `Fill` without type parameters gets the same answers.
- In C#, a part of a project file that Codegraph cannot read no longer puts most names of the project in doubt. An alias in the project file that only some builds have leaves only its own name open. A class takes no members from its interfaces, so one of .NET such as `IComparable` above it leaves nothing open either. In Humanizer, 1,800 definitions are now certain instead of likely, and 300 lists of references are complete instead of partial. A class of .NET with a name like that of an interface, such as `IPv4InterfaceProperties`, counts as a class.
- `codegraph apisurface` no longer lists renamed imports from outside the project as part of its public API. For example, `from werkzeug.wrappers import Response as BaseResponse` does not publish `BaseResponse` in the report unless the module lists it in `__all__`.
- `codegraph rdeps` now finds Rust files that import through a crate that re-exports another one. For example, `use facade::printer::Color` counts as a dependency on `facade` as well as the crate it exports as `printer`. Test-only imports stay out of the production dependency graph.
- In TypeScript, a namespace can have parts in several files. If one part calls `price()` and another part declares it, go-to-definition now suggests that function as a likely definition. Before, it found nothing.

### Internal

- Added a Clang-based checker for C and C++ that compares Codegraph's navigation, reference lists, and rename previews against compiler bindings.
- Add `npm run compare:release` to catch changes in definitions, reference coverage, rename safety, command results, and cached answers before publishing.

## [3.18.0] - 2026-12-31

### Changed

- `codegraph graph` and `collectGraph` now list the same file dependencies as every other command. Before, they read imports with simpler rules of their own. In a workspace such as Zod's, they called an import of another package of the workspace external, and they did not mark most type-only imports. `graph` now also saves and reuses the index like the other commands, unless you pass `--cache off`: every later run takes about half the time or less, while the first run on a small project takes about 0.1 s longer.
- `--resolve-node-modules`, `--resolution-hint` and `--dynamic-import-heuristics` no longer switch a whole project to the older TypeScript rules. All answers are now the ones without the option, except that an import which nothing in the project explains goes where the option leads it. A resolution hint no longer applies to Go: with the hint `.`, `import "errors"` led to a file `errors.go` in the project, although it always means the package of the standard library.
- Eleven optional fields of the library's types, such as `moduleRecords` in the report of the workers, never have a value any more, because only the older rules for Python, JavaScript and TypeScript gave them one. They stay in the types and are marked as deprecated. `collectImportsForFile` now also says where the name of a Python `import os` or `import a.b as c` stands (`localRange`).
- Go, Python, JavaScript and TypeScript have only the Rust engine now. `CODEGRAPH_ENGINE=typescript` no longer brings back their older answers, and Codegraph says so once when it is set. It still selects the older rules for C#, Java, Kotlin and Rust. A native addon that does not fit the version of Codegraph is now an error for these four languages; install the package again to repair it.
- For a deleted Go, Python, JavaScript or TypeScript file, `codegraph review` now lists the same symbols that the index listed while the file was there: also the members of its types, but no variables inside of functions.
- Java and Kotlin: when `Service` declares both `send(String)` and `send(int)`, `codegraph refs` now lists `service.send("text")` under the first method and `service.send(3)` under the second. Previously both lists missed both calls. Codegraph also follows calls between Java and Kotlin and includes links in Javadoc and KDoc. In Kotlin, it finds the enum property in `Status.PAID.label` and the method in `Status.entries.map { it.cost() }`. In a Kotlin script such as `build.gradle.kts`, `codegraph goto` finds a local variable inside `doLast { ... }` without mistaking it for a setting in another script. In a multiplatform project, `sink.write()` opens the version for the source set that contains the call. If a library outside the project could supply a closer match, `codegraph goto` can show a `likely definition, not certain`. The reference list stays partial and the rename is unsafe. Codegraph does not run Maven or Gradle, so it can miss generated code and custom source sets. To compare with the previous behavior, set `CODEGRAPH_ENGINE=typescript` for that command, for example `CODEGRAPH_ENGINE=typescript codegraph goto src/Client.java:12:17`.
- Rust answers are more accurate. The code that finds Rust definitions, references and callers, and checks whether a rename is safe, is now written in Rust, as it is for Go, JavaScript, TypeScript, Python and C#. For example, `store.lock().unwrap().find(id)?.name` now opens the field of the item, a call between two crates of a workspace opens the function, and of two functions under `#[cfg(feature = "tls")]` and `#[cfg(not(feature = "tls"))]` the one opens that the default features select. A rename of an exported macro now includes calls through paths such as `tools::stamp!()`. Codegraph still does not run Cargo or expand macros, so a use in the arguments of a custom macro keeps a reference list partial and a rename unsafe. If an answer looks wrong, `CODEGRAPH_ENGINE=typescript` gives the one of the previous engine.
- When the installed native addon is missing or does not match this version, Codegraph now warns once that C#, Java, Kotlin and Rust files are read by older rules that can answer differently. Reinstall `@lzehrung/codegraph` and run `codegraph doctor` to check.

### Fixed

- In C#, a rename preview could call the rename of a parameter safe although it left out a use. This happened when the body of a method with `=>` stands in `#if` and `#else`: only the branch that the newest .NET compiles was changed. The preview now says that the rename is not safe, and the list of references is marked as partial.
- Two kinds of extreme source files no longer end the process: a Go file with thousands of nested parentheses in its `//go:build` line, and a Python type between quotes with thousands of parts, such as `x: "A | A | ..."`. Codegraph now leaves such a line unread and marks the answers that it could change as incomplete.
- On Linux and macOS, Codegraph installed from npm now answers with its Rust engine, as it always did on Windows. From 3.14.0 to 3.17.0 it silently kept using the older TypeScript rules there, which are slower and less accurate. To see which one reads a project, run `codegraph doctor`: the section "Engine" lists every language. The index is rebuilt once after the update.
- Codegraph finds the exports of a clause that is written over several lines, such as `export { run }` with `from "./kit"` on the next line. JavaScript and TypeScript files with such a clause looked as if they did not export the name.
- Go-to-definition in Rust now suggests where names such as `server` and `Kind::Tar` in `#[case(server(1), Kind::Tar)]` or `Csv::new()` in a macro body are declared. In a macro argument such as `title=(title)`, it can suggest the outer variable for the value on the right. For `Self::Ok` in an implementation of a trait from another crate, it can suggest `type Ok = ...` in that implementation. These suggestions have low confidence and cannot make a rename safe.
- Report static C# methods as static in callable metadata while keeping extension methods callable on an instance.
- In TypeScript, `goToDefinition` can now offer a likely definition for a member reached through an array, map, set, promise, tuple or dictionary. For example, with `rows: Row[]`, `visit` in `rows.map(row => row.visit())` can open `Row.visit`. The suggestion does not count as a reference or make a rename safe.
- After a small edit, the build report no longer counts every JSON file of the project under `files.parsed`. A file that no language reads, such as `package.json` or `Cargo.toml`, counts as `cached` as long as it stays the same.

### Internal

- The answer snapshots that reviews compare no longer stop at Python projects with imports such as `import package.module`.
- CI now packs the four packages, installs them with npm into an empty folder and asks them for definitions and references on Linux. It runs when native code, a package manifest, packaging scripts or the lockfile change, and on `main`.
- The Rust accuracy checks now count implicit format arguments such as `println!("{sum}")` as references. Escaped braces and explicit formatting names are not local variable references.
- The new Rust support leaves modules under `#[cfg(test)]` out of the file dependencies, as 3.17.0 does, so `codegraph cycles` does not report a cycle between a file and its tests.
- Two tests now also pass with `CODEGRAPH_ENGINE=typescript`, the setting that answers with the older TypeScript code.
- The TypeScript accuracy comparison now accepts both positions TypeScript gives for a quoted property: the opening quote and the first character of the name.

## [3.17.0] - 2026-12-30

### Added

- Go-to-definition now opens the most likely declaration where nobody can prove what a name means, and says so: `codegraph goto` adds the line `note: likely definition, not certain`, and JSON has `confidence: "low"`. This goes for JavaScript, TypeScript, Python, Go and C#. Examples are a name in the template of a Vue or Svelte component, a method beside a file that could not be read, and a helper in a class whose base comes from a package. Before, these names had no definition. Reference lists stay `partial` there, and renames stay unsafe.

### Changed

- C# answers are more accurate. The code that finds C# definitions, references and callers, and checks whether a rename is safe, is now written in Rust, as it is for Go, JavaScript, TypeScript and Python. For example, if the class `Order` is split over two files, go-to-definition on `order.Total()` opens the method without parameters, and the list of references leaves out calls of `Total(currency)`. If an answer looks wrong, set the environment variable `CODEGRAPH_ENGINE=typescript` to use the older code.

### Fixed

- `previewRename` no longer refuses a rename because a file starts with a byte order mark. Many C# files do.
- References of a C# declaration are no longer called complete, and a rename no longer safe, when a Razor or XAML file spells the name. Nothing parses the C# in these files, so they now count as an open question. `.razor`, `.cshtml`, `.xaml` and `.axaml` files are part of the index and of text search from now on.

### Internal

- Add an independent Roslyn judge for C# definitions, references, and rename previews, plus runnable combinations that check whether a rename changes program output.
- Use the Java and Kotlin compilers to check Java and Kotlin go-to-definition results, reference lists, and rename previews in contributor tests. The tests include Java calls to Kotlin properties, such as `price.getCost()` resolving to `val cost`.
- Add `node scripts/accuracy/shared/lost.mjs <old-dist> <new-dist> <root>` for contributors. It asks two builds for go-to-definition at every name of a project and lists the answers that only the old build gives, for example after an engine takes over a language.
- Adds checks that compare Rust go-to-definition, references, and rename previews with Rust's own tools. For example, the checks flag a rename that changes a trait implementation without updating its matching declaration.
- Share the Rust engine rules for inherited members, overload selection and collection element types without changing C# answers.

## [3.16.0] - 2026-12-29

### Changed

- Python answers are more accurate and faster. The code that finds Python definitions, references and callers, and checks whether a rename is safe, is now written in Rust, as it is for Go, JavaScript and TypeScript since 3.14.0. After `self.repo = repo or Repo()`, for example, `self.repo.save()` now opens the method. The name of a module opens its file instead of the first function in it. `codegraph apisurface` follows `__all__` and says "partial" when a program computes that list. More renames are reported as not safe where Python can reach a name in a way that the code does not show, such as `getattr(obj, name)`. If an answer looks wrong, set the environment variable `CODEGRAPH_ENGINE=typescript` to use the older code.

### Fixed

- An MCP call no longer fails with "Retry this call" when the shared background server has crashed or ended just before it. The call starts a new server instead.
- In TypeScript, a type from outside no longer hides one of the project beside it. With `type Props = Omit<Own, "x"> & HTMLAttributes<HTMLDivElement>`, the rename of a member of `Own` was called safe since 3.14.0, although a use such as `props.save()` kept the old name. A member that one part of such a type declares is now also found if another part cannot be worked out.
- `codegraph implementations` now includes class fields initialized with arrow functions or function expressions; `codegraph callers` accepts a class field with a proven function type, and the call graph includes calls to function-typed interface properties. `codegraph subtypes` no longer treats a `declare module` block, which adds members to an existing type, as its own type. File outlines leave out function-type parameters and unnamed type members, but you can still find them by name. `codegraph graph --symbols-detailed` now shows imported names used by computed method keys and no longer records a Go receiver call as both a call and a use.
- In JavaScript and TypeScript, a value that a package gives back can be one that the project handed to it, as in `ctx.app.start()` or `this.props.store.save()`. Since 3.14.0 such a use was taken for a foreign one unless it came from a call, so the list of `start` was called complete and its rename safe. Renaming it then broke the program. This includes a value that a module of the project only passes on (`export { ctx } from "outside"`). The members of a package itself and of its classes stay foreign.

### Internal

- Contributor rules now ask that release notes, docs, help and error messages are written for readers who have never seen the project.

## [3.15.0] - 2026-12-28

### Changed

- The first search in a project is faster, because the search index is written in batches.
- Agent sessions and MCP servers need less memory. A session keeps only the newest state of the index instead of one for each edit, and an object for a declaration is made only when something reads it. In larger projects, the Rust engine keeps most files in a compact form until a question needs them. Native worker threads start only when other languages have at least 1 MB of source to parse.
- `search` and `explore` give an overloaded TypeScript function one result instead of one for each signature, so a small `--limit` leaves room for other matches. The result is the declaration with the body, and it matches the words of every signature's docstring.
- The Rust engine also reads the scripts of Vue and Svelte components, and it reads JavaScript and TypeScript in projects that have Vue, Svelte or Astro files. Such a project gets the same definitions, references, call edges and rename previews as any other. The name of an imported component opens the file of the component. A name that the markup or the styles of a component use keeps its references `partial` and its rename unsafe, as before. This now includes what a Svelte tag sets behind an arrow function, as in `<Card onclose={() => close()} {title} />`, Vue attributes with hyphens (`card-title` for `cardTitle`), a Vue binding without a value (`:card-title`), and names behind a brace in quotes (`{'}'}`). A rename in a component no longer accepts a reserved word. Of two scripts in one component, each has its own names: a rename in `<script setup>` no longer touches an export of the other script with the same name.
- Stdio MCP now waits for the first tool call before starting a shared project server if a saved search index is available. New projects still warm up at launch. The server exits after about one quiet minute, so the next call may take longer. It keeps the 30-minute timeout without a disk cache or while it holds a SQLite artifact path not supplied by `--artifact`. Clients with different warmup settings can share a server. HTTP servers keep their previous defaults.

### Fixed

- A question sent through the Node.js MCP bridge no longer fails with "fetch failed" when the shared server exits at that moment. The bridge connects to a new server.
- `import lib from "./lib.js"` of a CommonJS file leads to that file, and `lib.run` to its export `run`. A rename of an export is no longer called safe where `lib` itself is used as a value.
- In TypeScript, code in `namespace App.Parts { ... }` finds the names of `App`, and `App` and `Parts` are symbols of their own. Before, a rename of `App.Box` was called safe although it left such a use behind, so the program no longer compiled. A name that a nested namespace keeps for itself is no longer taken for the one around it in another part of that namespace.
- `refs` at a property of an object literal lists what `goto` opens there: the property of the type that the literal has, or for the short form `{ count }` the variable `count`. Since 3.14.0 it listed only the place itself.
- A `declare module "./app"` block can give a name of that module a value or a namespace that the module itself does not have. References of the name are now partial and its rename is unsafe. An interface that such a block declares for the first time no longer has an `extends` edge to itself.
- References are no longer called complete when Vue uses a variable such as `vFocus` as the directive `v-focus`, or when an Astro page takes a declaration by the name that an export clause gives it. A rename of `vFocus` is no longer called safe there.
- In TypeScript, a `namespace App` whose `{` stands on the next line holds the names in its body. Before, a use such as `App.Box` was not found, and a rename of `Box` was called safe without it.
- Fan-in and fan-out in hotspots, cycles, and impact reports count each neighboring file once, as documented. A file that imported a type and a value from another one in two statements counted twice.
- In TypeScript, a type behind three or more namespaces that only hold types is found, as in `row: App.Data.Rows.Row`. Before, the references of `Row` were called complete and its rename safe without that use.
- TypeScript code without semicolons is read right where a line starts with a name such as `in_use`, `in2` or `instanceof_x`. The parser took the start of the name for the operator `in` or `instanceof`, so definitions and references on that line and the one before it were missing.

### Internal

- Waiting timing jobs of the maintainer's lock run together and no longer hold back other jobs right away.
- The pre-merge review keeps a lane that reports `incomplete` for any reason, lists it with its reason and ends `incomplete` instead of failing and dropping the other lanes' results. Its timing session also times `findReferences`. The one-file timing there and in `bench:paired` adds a declaration to a median-sized source file instead of editing whichever file is listed first or appending a comment.

## [3.14.1] - 2026-12-28

### Changed

- The background MCP server starts from the bundled CLI instead of hundreds of separate files, so it is ready sooner and needs less memory before a project is open.
- A background MCP server uses less memory. It limits how much short-lived JavaScript memory Node.js may hold, and it no longer keeps a compressed copy of the saved index.

### Fixed

- A long session no longer grows with every edit. Each refresh of the index kept what the one before had learned about configs and manifests, and through it every refresh since the start.

## [3.14.0] - 2026-12-27

### Changed

- Long sessions use less memory. An agent session or MCP server with a disk cache keeps the index manifest that it last read or wrote, instead of parsing it again for every update, and saving the symbol graph makes fewer copies. The Rust engine also keeps what it knows about the files that did not change, and frees earlier states of the index soon after nothing uses them. In a project of 10,000 files, a session with two symbol graphs, three reopenings and four edits peaks at 0.8 GB instead of 1.9 GB, and at 1.6 GB with the TypeScript engine.
- Go, JavaScript and TypeScript are now read by a new engine, written in Rust and part of the native addon. Definitions, references, call edges and rename previews of these languages are right more often, and more lists are complete. The engine follows values through function results, collections and `await`, imports through the maps of a `package.json`, and overrides and implementations across files. It knows which files a build tag or an import condition selects. A rename preview edits everything that has to keep the same name, and refuses a new name that would change what other code means. A CommonJS module keeps the name under which it publishes a value when the value itself is renamed. Some answers differ on purpose. `paths` in a `tsconfig.json` replaces the `paths` of the config it extends, as in the compiler. The name of a whole module opens its file, or in Go the import that binds the name, instead of the first declaration in the file. A name with several build variants has its uses in the list of each variant. The rename of one variant, or of an exported Go method, is not called safe. The previous engine still reads every other language, and it reads JavaScript and TypeScript in projects with Vue, Svelte or Astro files. `codegraph doctor` names the engine of each language family. To go back, set `CODEGRAPH_ENGINE=typescript` and stop a running shared MCP server. Each engine keeps an index of its own.

### Fixed

- Callers and call graphs now follow a `go.work` that the project ignores when it names another module. Before, they kept the calls of the old one, also after a new command. In a Git project on Windows, an update now leaves out the files of a folder that a junction took out of the project, as a new index does. Before, it kept them, and a live session failed.
- Looking up an imported name that has many merged declarations, such as thousands of `export interface` blocks in one generated file, now takes time in proportion to their number instead of its square. Answers are unchanged.
- Rename previews report changed or replaced source files as unsafe instead of failing while checking for name collisions.
- A rename preview no longer calls it safe to name a JavaScript or TypeScript member `prototype`. Every class has a static member of that name already.
- A live session or MCP server now notices three kinds of change that it reported as `fresh` before: a source file that kept its size and modification time, an extended TypeScript config that did, and a data file in an ignored folder that appears or goes away where an import looks for it. A rename preview right after such a change no longer edits what the import used to mean. A detailed graph that was saved before the data file changed is no longer opened beside the newer index.

### Internal

- Check safe renames against both name bindings and compiler errors, score individual sites in partial reference lists, and flag lost answers and new wrong claims separately.
- Check stateful library, MCP stdio, and disk-backed CLI journeys against both cold builds and explicit answers, and verify the engine build and language ownership used by the conformance runners.
- Build reports count the files, cache reuse and source failures of the Rust engine. It keeps what it knows about a file that is only staged in Git, looks for browser replacements only in projects that map them, and lets a caller freeze the module records of an index. A graph delta asks for a full reload when the engine cannot read a source file. CI runs the suites about Go, JavaScript and TypeScript a second time with the TypeScript engine. Snapshots, accuracy scores and benchmarks name the engine that gave their answers.

## [3.13.0] - 2026-12-27

### Changed

- Index builds, session refreshes, and duplicate searches start fewer Git processes. Indexing a project outside Git no longer starts Git. Git commands used by architecture drift, impact analysis, and deleted-file review now time out instead of hanging indefinitely.
- An MCP client on stdio starts with less CPU work. Checking whether it can share the background process of its project now reads the installed files with reused buffers.
- MCP stdio sessions now use a smaller connector on Windows x64, Linux x64 and macOS ARM64 with a compatible Node.js runtime. Existing client settings still work. If the connector cannot start, Codegraph uses the Node.js bridge.

### Fixed

- Switching branches or merging while Codegraph refreshed its index could leave new files out for good, while answers were still called fresh. The next refresh now finds them.
- In a Linux container without an init process (plain `docker run`), `codegraph server stop` no longer fails after 5 seconds although the server has stopped, and a server that crashed there is replaced instead of being reported as unavailable. On Alpine, loading the native addon no longer prints the help text of `ldd`.
- `rename-preview` and `rename_preview` reject names that would change default test discovery in conventional Go, Python, Ruby, PHP, and Swift test files.
- Codegraph no longer hangs in a clone whose Git submodules are not checked out, for example after `git clone` without `--recurse-submodules`.

### Internal

- The maintainer's heavy-job lock no longer waits for a holder whose process ID went to another process, as after a restart of the machine. It now compares when that process started, as it already did for waiting jobs.
- Local builds can use a smaller MCP stdio process. The existing Node bridge remains available when the connector is absent.
- Known wrong or missing answers of the TypeScript engine that had no test are now pinned in the edge corpus and the call-form matrix, with the answer each language gives.
- The test of progress messages over stdio reads what the server sends. The MCP client library drops the last progress message when it arrives together with the answer, which failed a release run.
- The test suites no longer write installer locks, server locks, the compile cache or the native addon copy into the real user folders. Each test run points the user state and cache folders at its own temporary directory and deletes it at the end.

## [3.12.1] - 2026-12-26

### Fixed

- References of a parameter are no longer called complete when a call of its function passes it by name (`area(width=2)` in Python, PHP, Ruby, Swift and Kotlin) and that label is not listed. They report partial coverage and point at the label.
- A name that a Vue or Svelte file uses in its markup or styles no longer has complete references or a safe rename. Codegraph does not read that code, so it now reports partial coverage and points at the use.
- Python rename previews no longer call a rename safe when it leaves a project override, a related class's attribute declaration, or a literal `__all__` entry behind. References to attributes shared by related classes report partial coverage without losing their proven sites.
- A rename preview is no longer safe when the new name is a reserved word, a name the language calls itself (`main`, `__init__`), an unexported Go name that another package reads, or a name that already has a meaning where the renamed one is visible: a local around an edited use, a use the renamed declaration would take over, a field of the same type, or a declaration in another file of the package, namespace or module. The preview lists the place as a conflict.
- Outside C, C++ and Rust, renaming a member is no longer safe when a string equals its name, such as `getattr(x, "save")`, `obj["save"]` or a Go template field `{{.Title}}`. A rename does not edit strings, so the preview lists the string as an `unaccounted_occurrence`.
- Rename previews of functions, classes and values are no longer safe when a file that passes the name on with `export *` or a Python star import already exports the new name.
- TypeScript and TSX now parse four forms that were syntax errors: `using` as an ordinary name (and `for (using x of xs)`), `typeof import("x")` or `import("x").T[]` as a type argument, `export type * from "x"` and `export type * as ns from "x"`, and `in`/`out` variance modifiers. Go to definition, references, and rename now work in files that had these errors, and `f<typeof import("x")>(arg)` reads as a call instead of a comparison. `using x = v` and `await using x = v` now declare `x`, so navigation and rename no longer treat it as an outer name. Go to definition on a type-literal property or predefined type in a declaration header (`x` in `function pick(p: { x: number })`) now finds nothing instead of the function, so a rename from there no longer edits it.
- A JavaScript or TypeScript name that is used in the script of an Astro, MDX, HTML or Handlebars file no longer has complete references or a safe rename. Codegraph does not read that script, so it now reports partial coverage and names the file.
- A JavaScript `using a = one(),` declaration that continues on the next line now declares the names on that line too. Their uses no longer open an outer name of the same spelling.

### Internal

- The call-form matrix now asks nineteen scope and safety situations, each once a mistake in one language, of all fifteen languages: definition, references, call edges and rename, against answers that follow the language. Today's wrong and cautious answers are listed exactly, and the coverage report shows them.
- Python navigation is now scored against answers that do not come from Codegraph: Python's own scope rules and mypy say what each name in Flask, a part of the Python standard library and 42 small projects refers to, and every rename that Codegraph calls safe is applied to a copy and checked.

## [3.12.0] - 2026-12-25

### Changed

- Indexing uses at most 4 native worker threads. It no longer grows the pool to 8 in the middle of a large build, which cost much memory for little time. The library option `nativeThreads` still sets any other count.
- One-shot CLI commands are faster. On Windows, `--version` and `--help` take less than a third of the time, and `goto`, `symbols`, `search` and `status` on an indexed project take about half. Standalone installs now start the same bundled CLI as the npm package. The CLI keeps its compiled code in `<user cache>/codegraph/compile-cache`, about 2 MB for each installed version and Node version, and keeps at most eight, removing only folders that it or Node named there. `NODE_DISABLE_COMPILE_CACHE=1` turns this off, and `NODE_COMPILE_CACHE` moves it. On Windows, one-shot commands exit without the former 100 ms wait on Node 22, 24.20 and later, and 26.7 and later. A session now notices an edit that lands while it loads.
- Swift projects start faster. In paired fresh-process measurements, compiling the Swift extraction queries took 50 ms instead of 173 ms.

### Fixed

- C field navigation, references, and rename previews now follow the receiver's declared struct or union, including typedefs, project headers, and the type in `offsetof`. A function-pointer call names its field instead of a same-named free function. Unproven macro arguments can make a field rename unsafe.
- C++ inherited member lookup now resolves unqualified base names where the derived class declares them, including bases in namespaces reopened across headers and source files and classes nested in another class (`Outer::Base`). A base that is a class nested in another class (`struct D : Host::Base`) resolves the same way. Rename previews also flag virtual base methods with project overrides declared without a body.
- Mark member rename previews unsafe when an override or implementation may depend on a supertype outside the project, and identify the supertype at the declaration without changing the proposed edits.
- Go rename previews refuse names that would make a field, embedded field, or method collide with another member of the same type. Peers with provably exclusive build tags no longer cause these conflicts.
- Go `value, err := read()` now assigns an `err` that its block already declares, including parameters and named results, so go-to-definition, references, rename preview, and the detailed graph treat it as one variable. A name received by a `select` clause (`case v := <-ch:`) is now an indexed local. Go and Kotlin locals start after their declaration, so `compute := compute(x)` and `val name = name ?: return` read the outer name. A Go import path now names a package directory rather than a same-named file, so `path/filepath` no longer matches a project `path.go`, and `./pkg` no longer matches `pkg.go` or a vendored package.
- Resolve Kotlin companion constants used as arguments without binding a sibling's constant. Kotlin variadic parameters and C# nullable structs no longer resolve to members of their element or wrapped type, and nested receivers do not borrow inaccessible outer instance members.
- Python absolute imports no longer mistake siblings inside the importing package for top-level modules. Navigation, references, rename preview, and dependency graphs keep following imports reached through existing roots, and cached results update when package initializers are added or removed.
- Python star imports honor static `__all__` lists and otherwise exclude underscore-prefixed names unless the export list is dynamic. Explicit imports can still name a declaration outside the list. Package initializers expose the submodules they directly load unless later bindings shadow them. `findReferences` and `previewRename` include uses through an alias of the file's own module.
- Python member navigation and the detailed graph now follow attribute types, including access through `self.repo.save()`. References and rename previews include matching uses. When a receiver's type comes from assignments rather than an annotation, reference coverage is partial and rename previews are unsafe.
- Rename previews are now unsafe when a name is not a plain identifier, such as a C++ operator or destructor or a quoted TypeScript member, whose uses the preview does not edit. PHP variable renames keep the `$` and accept the new name with or without it, PHP property renames are now always unsafe, and Ruby `?` and `!` names are accepted as new method names.
- Ruby constant lookup now follows the written class and module nesting across indexed files, even without `require`. Superclasses, inherited calls, references and rename previews use the same declarations instead of picking a same-named constant from another scope.
- Rust inline modules and function blocks no longer leak their imports and items into other scopes. Go-to-definition, references, rename previews, and detailed call edges use the visible binding, including private parent names brought into test modules by `use super::*`. References and rename previews include proven `crate::` paths in macro bodies and leave unplaced candidates partial or unsafe.
- Keep Java loop variables, Kotlin loop and `when` variables and catch parameters, C# `using` and `fixed` variables, and C++ condition, initializer, and catch variables from hiding same-named declarations after their statement.
- JavaScript and TypeScript `let` and `const` variables of a plain `for` loop now belong to that loop. Two loops in one function no longer share one variable, and code after a loop, also at module level, no longer resolves to the loop variable, so renames of the outer name include those uses.
- The detailed graph no longer records a call to an inherited TypeScript method when a property signature on the receiver hides that method.
- Report partial reference coverage when an indexed same-name token cannot be accounted for. `refs` and `rename-preview` point to the token without adding it as a reference or suggesting an edit there.
- Follow scoped Kotlin and C# extension calls on proven receiver types and Java static members reached through a value. C# also recognizes a value name that doubles as its type qualifier. References and rename previews no longer silently omit these resolved uses.
- Zig go-to-definition, references, and rename now follow function parameters through their signatures and bodies without treating same-named method calls and field selectors as parameter uses.

### Internal

- Delete code that no entry point reaches, options that no caller sets, the reader for version 10 project snapshots (written by 2.3.x, whose implementation fingerprint no later build accepts) and a second copy of the cached-module path rewrite. The call-compatibility and callable-arity scanners now share one walk over strings, comments and delimiters. Answers, output, public declarations and cache upgrades are unchanged.
- Record the questions and answers of the language tests as portable engine cases, and ask the recorded engine about every other name in the same projects. Replays check another engine against the one reviewed recording that `tests/conform/baseline.json` names, for all languages or one language family. Engines that are broken on purpose show that the cases catch wrong answers.
- The test of syntax tree memory accepts the exit wait that Node releases before 24.20 need. It stopped a release that runs on Node 24.10.
- Add a sealed Go compiler answer set and scorer for definition, reference, and rename comparisons between engines.
- The answer ledger confirms a repeatable query error, such as the rename of a parameter, in batches and caches it. It ran each one in a fresh process on every replay, so a comparison with thousands of parameters took over an hour.
- The answer ledger shortens long reference and edit lists in `ledger.json`. A change that touched thousands of heavily used declarations failed to write its report.
- The answer ledger also shortens long reference site lists in `ledger.json`. The first version shortened only the edit lists, so a very large comparison still failed to write its report.
- Add a TypeScript compiler answer set and scorer for definition, reference, and rename comparisons between engines, with the answer format, scoring loop, and reports shared with the Go set.

## [3.11.0] - 2026-12-23

### Changed

- C++ projects start faster. In paired fresh-process measurements, compiling the C++ export and local symbol queries took 181 ms instead of 735 ms.

### Fixed

- In Java, Kotlin, Swift, and Rust, a comment inside a call or a parameter list no longer counts as an argument or a parameter. `save(user, /* force */ true)` opened an overload with one more parameter, and an override declared `save(int a, /* force */ int b)` no longer matched the method it overrides, so `goToDefinition`, `findReferences`, rename previews, and the call and override edges of the detailed graph agree again.
- C++ member navigation keeps using a pointer's written pointee type after an assignment, including when the assigned pointer names a derived class with a same-named member.
- C++ navigation and the call graph no longer choose between competing same-signature bodies from preprocessor branches. A type nominated by a block using-directive no longer resolves to an unrelated fallback branch, and a recovered value or callable declaration cannot stand in for a type argument.
- Index C++ data members written behind pointer, reference, or array declarators (`Doc* doc_;`, `Doc& ref_;`, `Doc items_[4];`), so go-to-definition, references, and rename find them like other data members.
- C++ classes whose head has an export or visibility macro before the name (`class LIB_API Widget : public Base {`) keep their name, members, base classes and rename sites, so go-to-definition, references, call edges and type hierarchy reach them instead of a class named after the macro.
- Resolve C++ members through a visible class definition even when the class was forward-declared. Competing definitions and different visible classes remain ambiguous.
- C++ members named without `this` inside a member function (`_parent->Unlink()` in `void XMLNode::Unlink() { ... }`, a base class's data member, or a member call from a class body) now resolve through the class and its proven bases, so go-to-definition, `findReferences`, rename previews, and call edges include them. A data member also types its receiver by its written declaration, including `this->a_->b()`, `(*a_).b()`, and `a_[i].b()` on pointers and arrays. A qualified call through a type alias (`base::check(id)` after `using base = P;`) no longer resolves to the enclosing class's own `check`, and macro-recovered constructor initializers no longer create call edges. Rename previews stay unsafe when a method may read an unverified inherited or anonymous-aggregate field.
- Resolve calls and member accesses on explicitly typed C++ receivers through visible namespaces and using declarations. Leave competing owners unresolved instead of selecting a same-named type from another namespace.
- Keep C++ prototype parameters in their own declarations so goto, references, rename preview, and call graphs do not confuse them with parameters or names in the enclosing scope.
- Go-to-definition on a C++ function definition opens that definition even when another overload accepts the same number of arguments. Ambiguous call sites still stay unresolved.
- C++ class, type and namespace names resolve to the class, type or namespace: the qualifier of an out-of-line definition (`void Foo::bar()`), every qualifier of a path (`lib::Foo::make`), and a type written in a parameter, member or variable declaration no longer resolve to a function, constructor or variable, a forward declaration and its definition count as one class, and a type name in a namespace reopened in another file finds the type that namespace declares in an included header. A constructor call (`Foo(1)`, `new Foo(1)`) of a class that declares constructors resolves only where the constructor is proven. C++ namespace and out-of-line static member renames stay unsafe when Codegraph cannot prove all declaration sites. Unscoped enum constants in a reopened namespace can resolve to their included declaration.
- Use the written types of C++ loop variables for member navigation and call graphs. Loop variables stay in their loop, and reassigning one does not hide its written type.
- C++ references report partial coverage and rename previews stay unsafe when a class, alias, enum, or namespace may be named by an unresolved use. This includes unresolved constructor expressions, type qualifiers supplied through block using-directives, and names spelled in opaque macro replacement lists.
- Go: references of a package variable or constant that another file declares again under a build constraint are reported as partial, and its rename as unsafe. A rename marked safe could break the build.
- Go: a name declared in a `var ( ... )` block resolves from every file of its package, and a local `var` block hides a package name. Before, go-to-definition found nothing, and a rename called safe left the uses in other files unchanged.
- Resolve Go method calls and field reads through written receiver types, including qualified pointers, named fields, typed range values, and unambiguous embedded members. Embedded generic heads keep their type-name answers, and alias references stay partial.
- `codegraph impact --ref-context` and the `refContext` option of `analyzeImpactFromDiff` show the reference lines of every directly affected file. Before, a file lost them when it was also a transitive dependent, which is every file that imports the changed one.
- Extensionless source imports no longer resolve to unrelated same-named files, such as a Swift import resolving to JSON or a TypeScript import resolving to Ruby. This also applies to opt-in dynamic import heuristics, and warm Astro and MDX indexes now refresh relative JSON imports when their targets disappear or return.
- Rust `super::` imports and written receiver types now agree on parent files in both `model.rs` and `model/mod.rs`, including inline and repeated qualifiers. Warm indexes refresh when a parent file or `mod` declaration is added, removed, or moved, and neither layout wins if both exist. Unresolved named relative imports no longer permit a safe rename of a possible target. File-level nested `pub use` groups forward named items and module aliases, so references and renames can reach downstream imports.
- Rust go-to-definition, references, and detailed call graphs now follow written receiver types, named struct fields, and local initializers with a written call result such as `Repo::new()`, including types imported through `use super::*` or `use a::{self}`. Unproven receivers and shorthand fields keep references partial and rename previews unsafe, and the call graph adds a Rust member call edge only where go-to-definition proves the same target.
- `goToDefinition`, `findReferences` and the detailed call graph now follow Swift's written types on properties, inherited properties, property chains and typed `for` bindings. A same-named type in an unrelated class no longer supplies the receiver's members. A written framework or standard-library type can reach a unique member added by a visible extension. References stay partial and rename previews unsafe for members of unindexed types and struct properties that may be named by synthesized initializer labels.
- TypeScript and TSX constructor parameter properties now resolve like declared instance fields in go-to-definition, references, rename previews, and the detailed call graph. Their constructor-local uses still name the same declaration. TypeScript field renames are now unsafe when a possible destructuring key, literal subscript, or indexed-access type cannot be updated. JavaScript destructured parameters named `readonly` and C# `ref readonly` parameters are no longer mistaken for fields.
- `goto` and `refs` now find TypeScript and TSX properties declared in interfaces and direct object type aliases. `rename-preview` lists only proven edits and stays unsafe when same-named structural uses are unproven.
- In Java, Kotlin and C#, `goToDefinition`, `findReferences`, `previewRename`, and detailed call edges now follow a receiver's written type in the file and scope declaring it, even after reassignment. Java statement bindings stay in their own statements, a creation with a class body proves no type for its named base, and a nested Java or Kotlin type does not borrow the written type of an outer field its bases may hide. Kotlin recognizes nullable receivers through `?.` and `!!.`; C# recognizes direct conditional member calls such as `field?.Method()`. A Kotlin primary-constructor parameter without `val` or `var` does not bind inside functions, accessors, or nested types.

### Internal

- The maintainer merge gate now runs `npm run docs:examples` after its other regeneration steps and commits the changed pages with them, so a code change that alters a generated documentation example no longer fails CI. `--finish` runs `npm run docs:examples:check` without writing, and `npm run check:fixtures` (so `check:pr`) includes the same check.
- The maintainer merge script no longer runs the full test suite locally when a change selects every suite; it waits for the CI run of the same suites.
- The local merge gate also runs the workspace symbol and unused export suites for a shared source change.
- The release publishes each npm package only when the registry serves the packages it depends on.
- The `codegraph-pre-merge` answer ledger runs six query processes instead of two to four.
- Added `npm run corpus:compile -- <go|rust> <tree>`, which compiles a third-party corpus tree in a sealed Docker container (dependencies pinned by lock file in a separate download container, no network and no bind mounts for the compile). AGENTS.md, CONTRIBUTING.md, the review workflows reference and the `codegraph-pre-merge` and `codegraph-fix` agent instructions now forbid building, checking, testing or running third-party project code on the host or in WSL.
- The generated fixture matrix no longer records its creation time, so a change that does not affect it does not redeploy the docs site.
- Test cleanup on Windows no longer waits for directories whose cache database is still open. The end of the run deletes them.

## [3.10.1] - 2026-12-23

### Fixed

- C references and rename previews report when selectors or designated initializers for simple field declarations cannot be verified.
- Fix 12 problems in command and tool output. MCP `file_deps`, `deps`, and `rdeps` list direct dependencies unless a `depth` is given, as their schema says, and pretty `refs` and `rename-preview` name the files that coverage skipped (`rename-preview --json` adds `uncheckedFiles` to the site). Pretty `callers`, `callees`, `supertypes`, and `subtypes` print `depth N`, `cycles` uses the singular and project-relative hint paths, `orient` groups each file under its folder, `symbols` prints the handle, `affected` suggests a higher `--depth`, and `search` no longer prints column `0` for a chunk. Pretty `impact` drops the empty gap after a file without symbols, and `impact` and `review` leave function-local variables out of their symbol lists and counts and say how many (`review --json` adds `functionScoped` to symbols).
- Go `goToDefinition` on the blank identifier `_` returns `not_found` instead of another `_` declaration in the package. `_` is no longer a symbol, a reference target, a rename handle, or a detailed graph node.
- Go field references and rename previews no longer claim completeness when a downstream package may use an exported field through another package's struct.
- Go `goToDefinition` no longer selects a method just because an unproven local receiver has the same name as its package type. An unresolved field selector no longer points to a same-named local. `findReferences` excludes those unproven sites and keeps coverage partial for the possible members.
- The packet help and the MCP portable-handle docs now say that printed columns are 1-based, matching the `symbols`, `search`, `refs` and `goto` output.
- Zig member selectors no longer fall back to same-named block-local declarations, so go-to-definition, references, and rename previews no longer mistake those selectors for local uses.
- PHP constructor-promoted parameters report partial references and unsafe rename previews when a same-named constructor argument cannot be verified.
- Member lookup no longer mistakes a receiver's own variable declaration or an initializer local for a member. It still finds members of explicit bodies such as C++ inline aggregates, Go inline interfaces, PHP anonymous classes, Zig container constants, and Kotlin enum entries.
- Resolve Python parameter and return annotations in the enclosing scope, including type parameters and unambiguous forward references. Reference and rename results include proven annotation uses without changing a same-named value parameter, and calls on the annotated class keep their call edges. Class and instance attribute renames stay unsafe when either can supply the same name and the initializer does not provably replace the class default.
- A receiver no longer borrows a type from a same-named outer variable when a closer binding shadows it. Unproven calls stay unresolved, and their possible references do not make a rename look safe.
- Rust let chains, `for` loops, and shorthand bindings in `let` statements and function parameters now resolve reads to the binding in scope rather than a same-named outer declaration. Rename previews preserve struct field names when expanding an unmodified shorthand binding.
- Rust go-to-definition, references, and rename previews now use the earlier binding in a `let` initializer or `let ... else` failure block. If a same-named pattern prevents resolution, including in a `for` loop body, the read stays unresolved and rename previews are unsafe. In ripgrep, 143 reads that wrongly pointed back to the pending `let` now stay unresolved, including four `for` pattern reads and four `hir::` path qualifiers. Macro selectors no longer reference same-named locals or free functions: 22 sites across 10 ripgrep declarations, plus four `label` selectors inside `let` initializers; bare arguments and calls still count.
- Rust field reads no longer resolve to same-named methods. Unresolved calls that may dispatch through `Deref` or another impl keep references partial and rename previews unsafe.
- Resolve Rust pattern bindings in `if let`, `while let`, `let ... else`, match arms, and closure parameters. Navigation, references, rename previews, and call edges use the binding in scope rather than a same-named outer declaration. A bare pattern that names a constant or unit variant imported through a glob remains `not_found`, with partial references and an unsafe rename preview.
- Swift optional, pattern, loop, and catch bindings now resolve to the correct local declaration instead of a same-named outer declaration. Bindings inside accessors no longer shadow names in sibling accessors or later type members. Implicit member names such as `.image` do not count as references to a same-named local.
- Swift member lookup uses the binding in scope instead of a same-named outer binding. Closure bodies use their own capture bindings, while capture initializers read outer bindings. For `[x]` and `[weak x]`, references to the outer binding are now partial, and rename previews that were safe are now unsafe.

### Security

- Update the transitive `hono` dependency to 4.13.28 for GHSA-fchq-xxfc-3c5m. The advisory concerns its AWS Lambda adapters, which Codegraph does not use.

### Documentation

- Show real command, tool, and program output in the CLI reference, the MCP server guide, the agent workflows guide, the search, chunking, library API, how-it-works, caching, and installation guides, and the benchmark and language-support guides. Each page opens with an overview, and one small sample project runs through them, including a `partial` reference answer, a complete task that changes a price helper, and a first run, a no-change run, an edit, and a `stale` session.
- Shorter, newcomer-friendly CLI reference, library API, caching, language-support, contributing and benchmark guides. Review workflow details moved to a separate maintainer reference (`docs/review-workflows.md`).
- The docs site header shows the name in lowercase, `codegraph`, as the CLI and packages spell it.

### Internal

- Confirm changed answer ledger targets and declaration-position replays in reordered batches. Use isolated checks for disagreements, failures, and a deterministic sample, falling back to isolated checks for every target to confirm if either sample disagrees. Use `--solo-all` to opt into isolated checks from the start.
- Add edge-corpus regressions for everyday cross-file receivers, shadowing, and false-safe renames. Record known wrong and missing answers so changes in either direction are visible.
- Generate and check the examples in the review workflows, CLI, MCP, agent workflows, search, chunking, library API, how-it-works, caching, installation, benchmark, and language-support guides from fixture answers, one committed sample project (`tests/fixtures/doc-tour`), committed example programs (`tests/fixtures/doc-programs`), a real MCP server, and the workflow test harness. Reject private data in generated and checked examples.
- The answer ledger tests pass in a checkout with uncommitted changes, such as the release job after it sets the package versions.
- Add `npm run recall` to measure the share of pinned member-use sites with a goto answer and check it against a committed per-language floor.
- Reuse worker-built answer snapshots, graph snapshots, and answer ledgers in pre-merge reviews.
- Reduce differential review overhead with language-matched evidence, deterministic preparation, and scoped cache checks. Keep independent verification of material findings and require a fixes review for substantive fix rounds.
- Each Vitest run writes its temporary files to one directory and deletes it at the end. The next run removes the directory of a run that was killed. Set `CODEGRAPH_KEEP_TEST_TEMP=1` to keep the files.
- Run routine heavy maintainer jobs in shared slots and keep paired timing exclusive. Use a local docs-only merge gate for prose and site changes while keeping documentation checks, exact-head CI and release safeguards.

## [3.10.0] - 2026-12-21

### Added

- `callers`, MCP `calls`, and `findCallers` now report proven direct calls from module scope and anonymous callbacks outside named callers. These source contexts have separate limits and leave the named caller list unchanged. Use `--no-caller-contexts` in the CLI or `includeCallerContexts: false` in MCP and the library to omit them.
- Each changed symbol in impact output (`analyzeImpactFromDiff`, `analyzeImpactStreaming`, `codegraph impact --json`, and MCP `impact`) now has `functionScoped: true` when it is a local or a parameter of a function, lambda, or comprehension. A caller can skip those symbols when it looks up references. Module-level declarations and type members do not carry the field.
- Preview updates to installed MCP entries and bundled skills with `codegraph install --refresh`; pass `--yes` to apply them without overwriting custom settings. This includes migrating older Cursor roots and OpenCode server entries, and `codegraph doctor` now points out integrations that can be refreshed.
- `codegraph doctor` and `codegraph status` report the installed version and suggest how to install a newer 3.x release. `codegraph doctor` also reports when the project's registered MCP owner or server uses a different version.

### Fixed

- Calls through closure parameters no longer count as calls to same-named functions or methods in Rust, Swift, C#, JavaScript, TypeScript, and TSX. Navigation resolves the call to the parameter, references to the outer declaration exclude it, and rename previews keep the two bindings separate.
- Resolve member calls on Go, TypeScript, and TSX locals from a resolved function or method's explicit return type. Go also uses the matching position of a written result list.
- Group Go functions and methods declared under exact opposite build tags for references, rename previews, and callers. Duplicate declarations without a proven pair now keep reference coverage partial and rename previews unsafe.
- Library impact analysis (`analyzeImpactFromDiff`, `analyzeImpactStreaming`, and the session and agent wrappers) now runs `git diff` in its `projectRoot` argument when the `git` provider has no `cwd`. Before, it ran in the working directory of the process. A caller that started in another repository got the diff of that repository and an empty impact.
- A call through a JavaScript, TypeScript, or TSX `catch` parameter or `for-in` or `for-of` variable (a loop body without braces too) no longer counts as a call of a same-named import or function. Navigation resolves the call to the variable, references and rename previews of the import leave the block out, and calls outside it still reach the import. A Rust local or parameter that a macro invocation in its scope spells as `name =` or as a `{name}` format capture now keeps `findReferences` partial and its rename preview unsafe, because the macro is not expanded. No reference is added or dropped. A capture inside the initializer of a `let` names the binding that the `let` shadows, and a function, type, constant, or static of that spelling stays complete.
- Resolve same-project Python imports from `src` when the root `pyproject.toml` explicitly selects the package, including Flask-style layouts. Nested projects and unsupported layouts do not supply a target, and a competing import keeps references partial and rename unsafe.
- The `markdownLinks` result of impact and review reports now keeps the case of directory names on Windows and macOS. Before, it printed `docs/Guide.md` for `Docs/Guide.md`, because it read the lowercased index keys, so its paths did not match the changed files or the result of `codegraph links`.
- The TypeScript and TSX call graph now finds methods inherited from generic base classes. Calls through a concrete receiver target its function-valued field when the field names the same function in its `typeof` annotation and initializer, rather than the interface method.

### Documentation

- The OpenCode section of `docs/mcp.md` now states that `codegraph install --target opencode` writes the `mcp.servers` entry and that `codegraph install --print-config opencode` prints it.
- The MCP server, agent workflow and how-it-works guides are shorter and written for users: setup and common tasks come first, Codegraph-specific terms are explained or replaced, and contributor-only cache details moved to a "Contributor notes" section of the caching guide. The MCP guide no longer suggests `explore` as a first step, the agent workflow guide no longer describes a nonexistent `native` wrapper option, and the library guide states that `mcpToolConcurrency` is shared by all sessions of one server.

### Internal

- The maintainer heavy lock retries a holder or queue record read, and a stale-record rename, that fails with a brief Windows sharing violation (EPERM, EBUSY, EACCES), instead of failing the waiting job.
- Reuse baseline snapshots and answer ledger queries across reviews with different heads. Rebuild evidence when its inputs change or its cache entry is incomplete.
- The affected-test selector (`npm run test:affected`) now also selects the top-level suites named for a language (`tests/<language>-*.test.ts`) when a source file of that language changes, and for every language when a shared scope file changes. These suites reach language code only through the public entry point, so import scanning missed them.

## [3.9.0] - 2026-12-20

### Changed

- Agent sessions and MCP servers use less memory after a build. They retain the same syntax views without the extraction captures that indexing has already used.

### Fixed

- Keep warm and cold index builds consistent when an import resolves through a file symlink that discovery without Git does not list, or when a Git-tracked file becomes a directory link.
- Fix warm builds and updates answering from a stale Rust crate graph after a same-size edit inside a Cargo manifest larger than 8 KiB. The resolver fingerprint hashed only the first and last 4 KiB of each `Cargo.toml`, so a same-length change in between (a renamed path dependency or a retargeted `[lib].path`, with the modification time restored) left importers bound to the old crate until another input changed. Each `Cargo.toml` is now hashed in full, so every warm build matches a cold build; a project whose manifests are all under 4 KiB sees no change.
- Fix an importer that stayed unresolved after a mapped path, such as `known.custom` under a `languages.extensions` mapping, pointed at a directory and then back at a file or a regular file again. Git lists a link to a directory as one file, so discovery kept it in the index as an empty module and the update that followed never checked the importers of an unresolved specifier; every warm update, session and reopened disk cache then disagreed with a cold build until the importer changed. A link to a directory is no longer listed as a source file by full builds or updates, so it leaves and rejoins the listing like any other removed or added path, and full builds with a module cache no longer keep an import bound to it.
- Go interface method declarations no longer appear as references to concrete methods with the same name. Go-to-definition, references, and the detailed call graph identify the interface declaration when the receiver's type is known. A receiver stays unresolved when multiple build-tag variants declare its package type. Rename previews warn when a method may be required for implicit interface satisfaction or a struct field may be named by an unresolved literal key.
- Go-to-definition, references, and rename previews now include directly declared fields and embedded type names in keyed Go literals, including one level of elision when a collection proves the struct type. Direct collection aliases such as `type Rows = []Row` are included in symbol lookup and detailed graphs. Unproven field owners and competing same-package type aliases keep rename previews unsafe. The detailed graph no longer reports a promoted Go method call when a skipped file in the receiver's package could hide it.
- Fix `findReferences`, `goToDefinition` and rename preview throwing on Go code when a file of the same package exceeds the syntax tree node or depth limit (for example a generated `manifest.go`). That file is now skipped when looking up methods and embedded members, the other files of the package keep their answers, and references report `partial` coverage with `parser_degraded` and the skipped file in `affectedFiles`. A method or field that Go promotes from an embedded type is not returned while the skipped file could hide it with a method of the outer type. A local variable inside a method body is no longer taken for a method of its receiver type.
- Go field references now stay partial, and rename previews unsafe, when a package-qualified embed can expose unchecked promoted selectors or literal keys. Same-named Go package types and aliases can be renamed together when opposite single build tags prove they are alternatives, including files with CRLF line endings.
- Keep unresolved Go package qualifiers and selectors from pointing at same-named declarations in the current package. Include proven Go result types in references and rename previews without confusing them with same-named parameters or fields. Function-type parameter declarations and bare identifiers no longer resolve to same-named struct fields.
- Keep `codegraph mcp serve` connected when its root cannot be safely scoped. Stdio and HTTP clients can initialize and list tools, and each tool call explains how to select or explicitly allow a root without starting analysis.
- A nested Python function no longer points to a same-named import or module declaration when an enclosing conditional `def` binds the name. References report partial coverage and rename previews are unsafe when the closure's target cannot be proven.
- Python assignments, unpacking, `with` and `except` aliases, walrus targets, and `del` now stay on the variable named by `global` or `nonlocal`, so go-to-definition and rename previews do not split it into two variables. If a `global` write is the only way a variable is initialized, its first binding in source order serves as the declaration within that module.
- Resolve Python closure calls to a later sibling function, including mutually recursive functions. Include the forward calls in reference results and rename previews, and report partial coverage when competing bindings make the target uncertain.
- Python closure reads no longer jump to a nested function definition when an assignment also binds that name in the enclosing function. Eager reads after the assignment use the local variable when the write is proven, and the wrapper input still reads the original definition. References to either declaration are partial and rename previews are unsafe; the decorator form still has a single binding.
- Fix a saved detailed symbol graph and query index being reused after a manifest edit that keeps every file's size and modification time, for example a Cargo `[lib].path` or path-dependency change that is later restored. The project snapshot identity now includes the resolver fingerprint, so a graph saved under one resolution no longer matches the same bytes under another and a fresh-process session load rebuilds it. A session that already holds an index still compares file sizes and modification times only, so it does not notice such an edit until another file changes or `--cache-strict` is used.

### Documentation

- Document why a cached import can stay unresolved when a Git-ignored file or file symlink appears, even though an uncached build resolves the import.

### Internal

- The local affected-test selection runs the edge corpus for shared indexing, graph, resolution and native changes, because those changes can move another language's corpus markers.
- Run only affected Vitest suites in `npm run check:pr` unless a shared test input needs a full run. Use `npm run test:affected -- --dry-run` to see why each suite was selected. CI retains full test coverage.
- Keep the affected-test selector focused on direct imports and explicit consumer suites, reuse freshly generated artifacts in the maintainer merge gate, and reduce Git-heavy regression test setup.
- Make waiters for the heavy lock take it in arrival order through ticket files next to the lock, so a short job queued early is no longer starved by newer jobs that happen to poll first, and list the queue in `--who-holds`.
- Add `npm run heavy -- <command>` to run any heavy local job under the same lock as `npm run merge:pr`, and report a lock file without a Codegraph holder record (such as one left by `flock`) instead of failing to parse it.
- Have `npm run heavy` record the command it starts, and let a waiter or `--clear-stale` take over a heavy lock automatically when its runner and that command are provably gone on this host, so cancelling a job no longer leaves a stale holder to clear by hand.
- Replay missing snapshot declarations by position on both builds and judge retargeted uses without comparing reference sets across declarations.
- Classify Python `goToDefinition` changes by the stores that can reach a function-local read. Report ambiguous targets as unclear and withheld multi-store targets as conservative losses.
- Add `--clear-stale` to `npm run heavy` and `npm run merge:pr`, which removes a stale heavy lock and its holder record only when the holder ran on this host, its PID is dead and no live process has its command line, and give the slowest Git-tracked graph-delta mutation oracle tests a loaded-runner timeout.
- Add a portable maintainer command that gates a rebased pull request, waits for CI on the exact pushed head, and prevents merges during an active release workflow.
- The maintainer merge command also takes main's copy for rebase conflicts in the call-form coverage doc and graph snapshots, which it regenerates, instead of stopping for manual resolution. Answer snapshot conflicts still stop.
- Limit the pre-merge review lock to fresh snapshots, answer ledgers, and paired timings. Reuse matching review evidence, and skip timing when neither the work counts nor core hot paths change.
- Use answer ledgers and snapshot diffs for pre-merge reviews. Limit probes on extra corpora and keep partial findings when a review lane runs out of time. Run performance checks when source, package, or benchmark files change.
- `codegraph-pre-merge` review lanes may create a symlink or junction for a link fixture inside their own scratch directory, pointing only inside that directory, and remove each link before deleting its directory. Links to checkouts, `node_modules`, the baseline or corpora stay forbidden.

## [3.8.0] - 2026-12-18

### Fixed

- Remove false `uses` edges from C and C++ declaration names to imported functions and types. Keep edges to imported variables and macros.
- Recover correct navigation and graph results after an interrupted disk cache update or a failed module-row write. Do not use older Python graph snapshots that lack proof of bindings to ignored files. If a non-strict update reuses bindings from before a scope manifest changed without a new file signature, defer the snapshot so the next build checks those bindings. If both the manifest and snapshot are lost, the next project build extracts the files again instead of using the cached rows.
- Report incomplete C++ references for unproven namespace qualifiers, types named through a block using-directive, and members named through a class-scope using-declaration. Rename previews for those targets are unsafe. A local class no longer supplies qualified member targets outside its scope.
- C++ `previewRename` no longer reports a type rename as safe when it cannot place a qualifier that names the type: a nested type between two qualifiers (`Inner` in `N::Outer::Inner::member`), or a namespace type used in a function when another function in the file or an included header declares a local type of the same name. `findReferences` is `partial` and `previewRename` is unsafe for those files, and the proven sites stay in the preview. A qualifier that lookup places on another type stays out: a decoy class or namespace that declares its own member of the same name, a type or template parameter that the use sees, and a qualified call that lands in a class with another path. Unrelated types, unique namespace types, and C answers are unchanged.
- Fix go-to-definition in Go that did not end, or used memory until the process stopped, at a local or parameter named like the package of its own type (`var bytes bytes.Buffer`, `func(bug bug.Bug)`) and at member uses through it. Such a site now reports `not_found`. References that such a use may name report partial coverage, so a rename preview through it is unsafe.
- Report partial reference coverage when a Java, Kotlin, TypeScript, or TSX method shares a name with a method in its inheritance chain. This includes named and anonymous implementations and methods inherited to implement an interface. A rename preview is unsafe when it cannot edit all related declarations.
- Python, Kotlin, PHP, and Swift named argument labels no longer read same-named caller locals or imports; proven recursive labels and same-file Kotlin constructor, annotation, and data-class `copy` labels keep their parameter references. Rename previews are unsafe for unproven Kotlin parameter labels or when a Python reassignment would leave the original parameter name unchanged. Java annotation element names and C# named arguments and initializer designators no longer create graph uses of unrelated imports or aliases. SCSS rename previews are unsafe when parser recovery cannot prove a local read at a named argument.
- Fix cache reuse when a file and its governing manifest use a different letter case for the same directory.
- A query-index or raw-query worker pool that a stopped batch or a cancelled query destroyed no longer ends the process when a worker result arrives after the destroy. The two pools now handle that late result as the native worker pool does.
- In Git updates, check untracked files with mapped extensions again when they become symbolic links, so ignored, missing, or out-of-project targets do not remain in the index.
- Go to definition on the name of a Python function, method, or class opens that declaration, with or without decorators. A local or parameter with the same name still resolves inside the body. Imports of public module functions and classes no longer resolve to a local or method with the same name.
- Python `goToDefinition` and `findReferences` now recognize loop, comprehension, starred and list targets, including names nested inside tuple targets. Comprehensions bind their own loop variables, but evaluate the first iterable and bind assignment expressions outside that scope; `global` and `nonlocal` still assign the outer name. Rebinding a variable or parameter keeps its reads and writes in one reference group, including module and class-body rebindings, `del`, proven imports, and proven recursive keyword labels; unproven uses still make rename unsafe. Module attributes, `from` imports, star imports and `__all__` reach module-level declarations rather than function locals or class members, and module path segments do not count as loop variable references.
- Python references and rename previews keep PEP 695 type parameters in generic headers and aliases separate from same-named locals. A file that could not be parsed no longer makes reference coverage partial just because it mentions an unrelated name imported by a module that also forwards the target.

### Documentation

- The language parity notes state five more conservative limits: a JVM member call on a foreign receiver beside a twice-declared package name, a member that both a parent class and an implemented interface declare, a PHP static call through a classmap-only class, and two C++ named-module import forms.

### Internal

- CI and release jobs pull their Node container images from the Docker Hub mirror on Google Container Registry, with the same pinned digest, because hosted runners failed anonymous Docker Hub pulls.
- Contributor guidance runs the full `npm run check:pr` gate once per change on the final rebased head, measures performance once, runs one `codegraph-pre-merge` review per change, and verifies fix rounds from the reviewer's repros and the answer ledger instead of a new review.
- Pin a bounded CPython standard-library corpus and add `npm run answers:ledger` to classify changed snapshot answers with isolated queries and a Python scope oracle.
- Share a typed path context across index builds and file listings without changing path spelling or lookup keys.

## [3.7.0] - 2026-12-15

### Fixed

- Report `findReferences` as `partial` with `unresolved_import`, and `previewRename` as unsafe, for a C++ declaration that a module declared in two files exports, when a C++ file imports that module. A local, a parameter, a private member, and a declaration the module keeps to itself stay complete and safe to rename, and so does every declaration when only a file of another language spells the module. The import binds neither declarer, so the call stays unresolved, but its references were reported `complete` and the rename `safe`.
- C++ rename previews no longer leave behind an include-linked function prototype or its qualified callers while reporting the rename as safe. References and rename edits cover both declarations when their identity is proven; uncertain matches make the preview unsafe.
- C++ type rename previews now include proven `using` declarations, `using` alias targets, `typedef` targets, and qualified type names in the declaring file without changing distinct alias names. If an indirect include may hide a type use, the preview is unsafe rather than claiming all uses were found. Class rename previews are also unsafe when the class declares a constructor or destructor.
- Keep import targets correct when two file-list builds run while a target is missing. Recheck imports in C++ headers when their first module declarer appears or a conflicting declarer returns.
- Fixed stale file dependency edges after an imported file is renamed back, both in repeated builds from an explicit file list and in full-discovery disk-cache builds when the importer's cached module row is missing.
- Report `findReferences` as `partial` with `unresolved_import`, and `previewRename` as unsafe, for a Java or Kotlin declaration whose name two or more files declare in one package, when a file imports that name or has a use of it, from the same package or through `import lib.*`, that resolves to no declaration. Those uses stayed unresolved while the references were reported `complete` and the rename `safe`; this covers Kotlin overloads and extensions and a class beside its same-named factory function. A file whose uses all bind (by receiver, by argument count, or through an explicit import of another package's name such as `import java.io.IOException`), a same-named declaration in another package, a name with one declarer, and a name nothing imports or uses stay complete and safe to rename.
- Restore affected Rust imports in cached builds when a Cargo library's `src/lib.rs` returns, without rebuilding unrelated importers.
- Fix file discovery, incremental indexing, and import resolution for projects opened at a Windows `subst` drive root on Node.js versions with a drive-root listing bug.

### Internal

- `codegraph-pre-merge` splits `goals` into items at line breaks and numbered clauses (`(1)`, `1.`) instead of at every sentence, so a paragraph of checks gives one item per check. A goal accounting mistake that a lane repeats after its correction round no longer fails the review: the lane keeps its findings and measurements, the item counts as not probed, the report lists it as an unprobed goal, the outcome is not clean, and a rerun with the same `scratch` runs only the lanes that own it. `codegraph-fix` reports the status `incomplete` while its review leaves a goal item unprobed.
- Pin go-to-definition, references with coverage, call edges, and rename preview for a reopened disk cache after scoped file-list builds omit C++ module declarers or their importer.

## [3.6.1] - 2026-12-13

### Fixed

- Index updates now find new and edited files below a scan root that Git ignores. Exact file scopes no longer reuse or change the shared project index; scoped `inspect` and `hotspots` parse only the selected files on each run. Agent sessions report the files accepted by the index. A warm bare file listing checks current ignore rules, which can add six Git processes and a probe in each candidate directory.
- Detailed symbol graphs no longer emit false `uses` edges when a declaration name matches an imported symbol of the same name across non-C-family source languages (including Rust, TypeScript, JavaScript, Python, PHP, Go, Java, Kotlin, Ruby, Swift, and Zig, in addition to C#). C and C++ keep their existing detailed-graph behavior because their declaration-name hook also drives scope construction.
- A build over an explicit file list (`buildProjectIndexFromFiles`, and `index` or `graph` with `--changed-since` or `--git-base`) now follows a file that is deleted and later restored, moved away and back, or created while an importer stays in the list. Before, an unchanged importer could keep an unresolved import, so go-to-definition, references, and the detailed graph differed from a cold build. The build now deletes the cached row of a file it proves missing and extracts an importer again when a file edge matches its unresolved import or re-export, including Java named static imports. A build that reads but does not rewrite a manifest skips replacement rows for importers found stale before edge collection and for JSON import repairs; the project snapshot rejects rows with a different key.
- Warm builds now refresh Go imports when a `go.work` names a sibling module and its listed `go.mod` is added, changed, or removed.
- Adding the first source under a TypeScript config or deleting the last one no longer causes the next update to rebuild the project.
- A warm build no longer reuses a saved detailed symbol graph after a `composer.json`, `go.mod` or other scope manifest changes while its size and modification time stay the same. The project snapshot identity now includes the scope-manifest row digests.

## [3.6.0] - 2026-12-10

### Changed

- Reject cache flags on `drift`, on `graph` without an index build, on `cycles` with scan roots, and on `file` without `--include-graph-context`. `search --mode path` requires `--from` for `--cache` or `--cache-verify`, and `graph-delta --cache-verify` requires `--cache disk`.
- Large index builds grow the automatic native worker pool only when the main thread has time to process more results. `BuildReport.workerPool.threads` now counts the worker slots the pool had when the build ended, which can be fewer than the pool's ceiling. If the extra workers cannot start, the build finishes on the first ones and reports `startupError` with `enabled: true`. Explicit concurrency settings still take precedence.

### Fixed

- Project discovery and incremental updates now honor the same Git ignore rules through directory aliases and Windows short paths as at the real project root, without changing the paths reported to callers. `graph-delta` reports the corresponding edge changes when a nested ignore rule hides or reveals an untracked file.
- Use the same default cache validation in CLI index builds, so switching from `index` to `inspect` and back does not reparse unchanged files outside Git. `inspect` and `hotspots` now honor `--cache-strict` and `--cache-verify`, including for edits that keep file size and modification time unchanged.
- Cursor configs written by `codegraph install` now pass `${workspaceFolder}` as the MCP root, so the server follows each workspace instead of the process working directory. Existing installer-written Cursor entries with `--root .` are updated on the next install.
- `graph-delta` and `buildGraphDelta` now report edges that move in unchanged importers and retain both spellings of case-only renames. The CLI honors discovery in `codegraph.config.json`, and its unfiltered `changedFiles` lists only changed sources or sources whose outgoing edges moved. Filtered reports require a full graph reload when they miss a changed edge owner, including an owner changed in the worktree outside a Git range; changes to project-wide edges also require a reload.
- `codegraph mcp serve` started at a filesystem root such as `E:/` or `/` now reports that a project must be selected, instead of an unknown scope after a permission error on a system directory such as `System Volume Information`.
- The memory module cache no longer mixes the rows of two project roots when one root's path ends in `::` and a name. A build could list a sibling root's row as a deleted file and remove it, so a later build of that root lost warm rows.
- An index build that fails or is stopped while native workers are still parsing no longer ends the process with `Unexpected message from Worker`. The pool now ignores the late result of a worker it terminated, and records a worker failure that no task was waiting on in `BuildReport.workerPool.errors`, with an empty `file`, instead of ending the process.
- PHP imports in a monorepo now resolve through each `composer.json` above a package's own, nearest first up to the project root, when the package's own `composer.json` does not map the name, as in Laravel's framework repository; editing, adding, or deleting any of those files re-resolves the PHP files below it, and an edit to a widely imported class now extracts its importers in other packages again, as a project with one root `composer.json` already did. A class that a `require` or `include` proves now also gets a `uses` edge, including a class that a function names only as a parameter type. References of a declaration whose exact qualified name a `use` spells without binding it are now `partial` with `unresolved_import` and its rename preview is unsafe, where they claimed `complete` and safe without that `use` line. A method call now reaches the method a parent class or trait declares even when an interface the class implements declares it too, where it stayed unresolved or reached the interface's declaration; when that parent does not implement the interface itself, references of both methods stay `partial` and their rename previews unsafe, as a rename of either alone would leave the class without an implementation.
- PHP qualified class, function, and constant names resolve through a `use` alias only in their first segment. Rooted names no longer bind unrelated imports with the same last segment, even when the rooted name is not indexed.
- A child directory whose name starts with two dots, such as `..helpers`, is no longer treated as outside the project. A file that re-exports from it keeps the same public surface at every checkout location, and the same name no longer drops a Git blob hash, a doctor artifact, a Rust crate scope, or a nested package manifest for external imports. `buildDeletedFileSnapshots` reads a deleted file in such a directory from a Git revision. The MCP `query_sqlite` freshness check now excludes a file under such a child of the artifact output directory, as it does for any other child of that directory, instead of reporting it as a changed source file.
- A shared MCP owner that is busy for more than 3 seconds, such as while it builds an index on a loaded machine, is no longer reported as unreachable, and a stdio client's tool call no longer fails with "no longer authenticated" because of it. `codegraph server status`, `server start`, `server stop`, and the stdio bridge now give a running owner 15 seconds to answer the health check, and report an owner whose process has exited as stale at once instead of after a 3 second wait.
- Agent sessions follow a TypeScript config in more cases. An update that indexes the first source below a directory records the configs that directory extends, and a session that the Windows file watcher serves compares a config under `node_modules`, which the watcher ignores, before it skips a freshness scan. A config that changes while the index is being built is now a change, not part of the snapshot, and a project snapshot that never recorded its unlisted Python bindings is signed again, after the importers of those modules are extracted again, before anything it selects is read. A `jsconfig.json` is still not read for path aliases; the language parity notes list that as a limit.
- A shared MCP owner now starts within its 15 second deadline on a heavily loaded machine; it no longer reads its runtime files one at a time before reporting ready.
- Fix an update that served a stale module after a disk build stopped before it wrote its manifest. Such a build leaves newer module rows beside the older project snapshot, and a later update used them when the source returned to the snapshot's bytes. The same happened after a build over a list of files, and a deleted file's row could reappear as a module. The snapshot now serves a module row only under the key of the file's recorded signature, and extracts the file again otherwise.

### Documentation

- The PHP limits list states that a `use` import of a class declared in several files, with no Composer mapping, binds the first file in path order.

### Internal

- Add `--jobs <n>` to `scripts/answer-snapshot-corpora.mjs` to index several pinned corpora at once with byte-identical snapshot files and the same failures as `--jobs 1`.
- CI runs static checks once, shares one Linux build, and checks coverage across four test shards. Docs-only pull requests skip builds and tests. The macOS source lane runs only when you start CI manually. Use `npm run check:pr` for local checks before opening a pull request.
- The release package funnel expects the Cursor entry that `codegraph install` writes (`--root ${workspaceFolder}`) and expands it to the opened workspace, as Cursor does, before the MCP handshake. Its test takes that entry from the installer itself.
- The graph dependency audit now counts a module-level instance of any class that a function changes as module state, so a cache wrapped in its own class no longer escapes the registry.
- Moved the SQL, Terraform, SCSS, and AngularJS source folders under `src/languages/` so every language implementation lives in one place.
- Pin what go-to-definition, references, calls, and rename answer after a manifest edit, compared with a cold build of the same files. The tests cover a TypeScript package export and a `tsconfig.json` remap, a Cargo `[lib].path` rebind and a removed path dependency, nested Composer and Go manifest edits against a saved graph, and a grouped declaration that grows into several search rows.
- The native worker pool queues every extraction task for a free worker instead of refusing it once a queue limit is reached. A build whose pool is still at its starting size no longer parses a file on the main thread because the queue was full, and `BuildReport.workerPool` no longer counts that refusal as a failed task.
- Add a source guard for path identity operations and reasoned declarations for deliberate exceptions. After initial adoption, the baseline can only shrink, and pull request CI rejects new entries.
- PHP tests now pin `uses` edges and competing-declaration references for qualified names, competing base declarations for inherited and `parent::` calls, `autoload.files` import counts across `composer.json` edits, guarded declarations beside an unrelated Composer autoload set, a same-last-name import beside a namespace prefix, and the duplicate-declaration limit behind a prefixed name.
- `codegraph-pre-merge` runs the base and head answer and graph snapshots itself, while Prepare runs, and gives the regression lane per-file record diffs; classified counts below the diffs fail the review. It caches each snapshot by the exact build, inputs, scripts, and runtime, so a shared baseline or a rerun of the same head reuses it, and bounds the cache with `cacheMaxBytes`. A deterministic work matrix counts file-system calls for base and head on Hono and Humanizer copies across ordinary update steps, and runs persisted-data mutation cases; every count where head does more work and every head-only reopen difference becomes a candidate that the owning lane and Verify must rule on. Reviewers cannot accept a candidate: a reproduced one goes to `needsAcceptance` until the caller accepts it by fingerprint with `acceptedCosts` or fixes it. Each lane owns separate checks, a rerun with the same `scratch` reuses every finished lane, and `mode: "fixes"` reviews a fix round against the previous result. A lane result that breaks a workflow check goes back to that lane once before the review fails. `scripts/graph-edge-snapshot.mjs --dist <path>` records another build's graph edges for the checkout's own fixtures, so base and head builds compare on identical input bytes.
- Prepare pinned benchmark checkouts before pre-merge review, reuse complete answer snapshot files, merge duplicate findings from different lanes, and report wall time and agent attempts for each phase and lane.
- A disk update that finds no changed file no longer computes a module row key for every listed file. The project snapshot records the key of each file's module row, and the key options they were computed under, when it is written; a load compares each row's key with the recorded one. A project snapshot written before this change serves no module row, and existing caches rebuild once.
- Windows CI runs `tests/atomic-file.test.ts`, so the Windows-only device and named-pipe write tests run on every pull request instead of never.
- CI splits the Windows job into one build and two parallel test jobs that reuse it, and runs the Linux coverage suite in six shards of two Vitest workers each.

## [3.5.0] - 2026-12-05

### Added

- Chunks from `chunkFile()`, `chunkTextFile()`, `chunkSFCFile()` and `codegraph chunk --json` carry `kind`, a normalized kind that is the same in every language (`function`, `method`, `class`, `struct`, `interface`, `enum`, `type`, `impl`, `module`, `variable`, `property`, `macro`, `import`, `rule`, `element`, `statement`, `block`, `comment`, `code` or `text`, exported as the `ChunkKind` type), and `names`, every name the chunk's declarations bind. A function or variable declared directly inside a class, struct, interface, enum or impl is a `method` or `property`, and `type` keeps the language's own label.
- Chunks from `chunkFile()`, `chunkTextFile()`, `chunkSFCFile()` and `codegraph chunk --json` carry `startOffset` and `endOffset` (UTF-16 offsets into the source, end exclusive), `depth` (the declarations around the chunk) and, below file level, `parentId` (the chunk where the enclosing declaration starts). The library's `layout` option (`partition` or `nested`) chooses between chunks that never overlap and chunks that also cover each declaration inside a whole one.
- `chunkPath()` chunks a project file as `codegraph chunk` does, with paths and chunk IDs relative to the project root, and `chunkIdAt()` returns the ID of the chunk at an offset or line of a project file. `codegraph chunk` accepts `--root` and `--layout partition|nested`, so the CLI can also return the overlapping `nested` chunks. The new chunking guide (`docs/chunking.md`) describes the layouts, chunk fields, kinds, names and IDs.

### Changed

- `codegraph chunk` reports `filePath` relative to `--root` (the current directory by default), with `/` separators, and chunk IDs use that path, so a file gets the same IDs in every checkout; before, both held the absolute path. A file outside `--root`, also through a link, now exits with code 2 instead of being chunked. Pretty output indents each chunk by its depth and shows its `kind` and `names` instead of its type and name.
- A chunk holding several declarations has no `name` and lists them all in `names`, so its `name` and chunk ID change: at default settings, a chunk that `minTokens` merges from declarations of different names (before, it took the first name), a Python assignment to several targets (a starred target included), a Go `type` declaration of several types or aliases, a PHP `const` declaring several constants, a Swift property declaration with several bindings, and a C or C++ `typedef` of several names, including those behind pointer, array and function declarators. A JavaScript or TypeScript statement that binds several names (`export const a = () => 1, b = 2;`) is one such `module_var` chunk, with the comments inside it, instead of part of a `misc` chunk; split over the budget, each piece of a declaration of several names lists only the names whose token lies in it, so a piece lists a name only when it holds the name's text. A C or C++ typedef of a pointer, array or function type (`typedef int (*Mapper)(int);`) and a Go alias (`type Alias = T`) are `type` chunks of their name instead of part of a `misc` chunk. `codegraph search`, `codegraph explore` and the MCP `search` and `explore` tools label such a chunk by its names (`a, b (file)`) and index each name with its text; the search sidecar rebuilds its stored chunks once after the upgrade.
- `chunkFile()`, `chunkSFCFile()` and `codegraph chunk` now partition the source, so default chunk output no longer overlaps: a declaration within the budget is one chunk without chunks of the declarations inside it, and a larger declaration splits into its head and its members instead of line pieces that repeated them. Pass `layout: "nested"` to `chunkFile()` or `chunkSFCFile()` to restore the overlapping chunks of the declarations inside a whole chunk.
- `codegraph search`, `codegraph explore` and the MCP `search` and `explore` tools index the partitioned chunks, so a class and a method inside it no longer return two results over the same lines. The search sidecar rebuilds its stored chunks once after the upgrade.
- A comment or code that starts on the line where a chunk ends, such as a trailing comment or the comma after an object member, now joins that chunk instead of becoming a chunk of its own. Whitespace between chunks splits at its last line break, so the indentation of a line belongs to the chunk that starts on it and neighboring chunks no longer share a line.

### Fixed

- An agent session with a disk cache in a project without Git now indexes the new spelling of a file after a case-only rename on a case-insensitive file system, so its graph and answers match a cold build.
- Agent sessions and cached builds now notice an edit to a TypeScript config that another config extends, through a chain of configs or a package-style `extends`, so a changed `paths` or `baseUrl` no longer serves a stale graph, import targets, or answers until the next full rebuild. A package-style `extends` target that is installed, deleted, or restored after the session started is noticed too. An agent session counts a changed config that it reads once against its automatic refresh limits, by its file count and its size, however the config's path is spelled. The disk caches of projects with a TypeScript config rebuild once after the upgrade.
- A rebuild that binds a Python `from pkg import name` to an ignored or otherwise unlisted `name.py`, `name.pyi`, or `name/__init__.py` no longer serves the earlier detailed graph from the disk cache with the old `import` binding kind. A directory with no initializer (a namespace package) is not covered. A warm update still does not notice such a module appearing or going until the importer or the package initializer changes or the cache is rebuilt, which `docs/language-parity.md` now states. The disk caches of projects with such Python bindings rebuild once after the upgrade.

### Internal

- Every pull request now adds a `changes/unreleased/<slug>.md` fragment, and `npm run changes:check` fails when a branch adds or edits none, except on a push to `main` and on a release commit. The new `Documentation` and `Internal` sections hold documentation, refactor, test, CI, tooling, and internal performance entries, and each release publishes every fragment in `CHANGELOG.md` and in the GitHub release notes.
- The watched-freshness MCP handler test that holds a search-index build no longer fails intermittently on a slow or loaded machine. Its first call builds the index and used to run on the same 300 ms `index_building` budget as the call that must answer `index_building`, so a cold build slower than that answered `index_building` to the first call. The test now fakes the budget timer and ends it after the change arrives. The MCP handlers and servers are unchanged.
- Vitest now loads the built package in `dist` natively, so tests that import it (answer snapshots, the MCP docs benchmark) get one module graph. Before, a checkout whose path length matched the Vitest install path evaluated some `dist` modules twice, and the answer-snapshot test failed on an `instanceof` check.

## [3.4.0] - 2026-12-04

### Changed

- `chunkFile()` and `codegraph chunk` now cut a chunk for the whole declaration, with its `export` keyword, `declare`, decorators or attributes, and the comments that start their own line directly before it; before, a JavaScript or TypeScript method, function-valued variable or namespace chunk held only its body, and a doc comment became a separate chunk. No chunk is whitespace only or has zero tokens, `endLine` is the line where the chunk text ends, and a JavaScript or TypeScript variable gets a chunk only at module scope, so local variables, nested object literals and JSX elements no longer get a chunk of their own. A statement that binds several names still gets no chunk of its own and stays in a `misc` chunk; an anonymous default export of a function or arrow is a chunk of the whole statement, an exported plain constant is a `module_var` chunk, a concise arrow function under an object key is a named chunk, and comments inside a callback stay in the enclosing chunk. Blank lines join a neighbouring chunk instead of forming a chunk of their own. Rust `trait` items and `impl` blocks, C# constructors and properties, Ruby setter and operator methods, named Zig containers, decorated Python definitions and TypeScript `abstract class` declarations are now chunks. Each chunk has `mode` (`grammar` or `text`), and `fallback` says when a file was not chunked cleanly with its grammar (`parse-error`, `query-failure` or `no-grammar`); `codegraph chunk --language markdown` is accepted and chunks Markdown, MDX, Astro, Handlebars, reStructuredText and AsciiDoc as text with `no-grammar`. The new `maxChars` option and `--max-chars` flag cap the characters in a chunk, default 16 times `maxTokens`, so a minified line no longer becomes one huge chunk; duplicate detection keeps its earlier chunking, so its units are unchanged. The default token count is now `estimateTokens()`: a word of ASCII letters, digits and `_` counts 1 token for every 8 characters, and every other non-whitespace character counts 1 token. It replaces the whitespace-separated word count, so code with much punctuation counts more tokens than before and chunks are smaller at the same `maxTokens`; a custom `tokenizer` still takes priority. Chunking a statement with thousands of declarators no longer runs out of memory, because the native `runQuery` can return the text of name captures only. Search indexes built from the old chunks rebuild on the next run.
- `codegraph graph-delta` and `buildGraphDelta` now say when a delta cannot be applied incrementally. When the discovery configuration changed (an ignore file, a Git exclude file, or a root project manifest such as `package.json`), or Git stopped listing an indexed file, the files that import a hidden or shown file resolve differently without an edit, and the delta cannot list those edges. It cannot either when the update drops a file that an agent session indexed at a caller's request although discovery does not list it. In both cases the JSON report has `requiresFullGraph: true` with empty `added` and `removed`, and the text report says a full graph reload is required. Every other delta is unchanged, and a first run with no earlier manifest still lists the edges of the files it names.

### Fixed

- A warm build (`codegraph index`, agent sessions, and the cached library builds) now binds an import like a cold build once the file it names is restored or added: an SCSS `@use`, `@forward`, or `@import` of a Sass partial, a `from "."` import of a directory's `index` file, and a link or import that spells the whole file name, such as a Markdown link to `docs/guide.md#top`. Before, the importer kept the target unresolved until it changed, so go-to-definition, references, and the file graph missed it.
- A warm build (`codegraph index`, agent sessions, and the cached library builds) now drops a file that a new or edited `.gitignore` or Git exclude file hides, and re-resolves the files that import it, as a cold build does. Before, C#, Java, Kotlin, and C++ files kept resolving a namespace, package, or module to the hidden file, so go-to-definition, references, and the file graph still pointed at it. A file that a caller named while a rule hid it is left out of an agent session's file list while the rule still hides it, and listed again once the rule stops.
- A warm build (`codegraph index`, agent sessions, and the cached library builds) now indexes a new untracked file whose extension `languages.extensions` maps to a language, as a cold build does, and restores such a file when an ignore rule stops hiding it. Before, a warm update listed only the built-in extensions among untracked files, so the file stayed out of the index and the files that import it kept an unresolved import until a cold build. A warm update also finds an edit to such a file by its stat, as it does for a file with a built-in extension; before, it kept the file's old imports, so go-to-definition, references and rename edits answered for the old target.
- A warm build (`codegraph index`, agent sessions, and the cached library builds) now re-resolves the PHP, Go, Java, and Kotlin files below a `composer.json`, `go.mod`, or `go.work` that is edited, added, or deleted, or below a Maven or Gradle build file that is added or deleted, as a cold build does. Before, those files kept resolving their imports through the old manifest, nested or at the project root, so go-to-definition, references, and the file graph still followed it. `codegraph graph-delta` reports `requiresFullGraph` for such a change to a nested manifest when the run does not name the files below it, as with `--include-glob`, because their edges move without an edit.
- On a Windows ReFS volume, such as a Dev Drive, `codegraph index`, `codegraph graph`, `codegraph file`, `codegraph rename-preview`, the MCP workspace config, and the `buildProjectIndexFromFiles` and `getCodegraphFileView` library functions no longer fail on every file with `File changed between verification and open` under Node 22.16 and the other Node releases that bundle libuv 1.49 or 1.50 (Node 23.1 through 23.11 and Node 24.0 and 24.1). Those libuv versions report a wrong volume number for a path-based `stat` on ReFS, so the check took every file for a swapped one. The check still compares the inode and the creation time and rejects a file replaced after it was verified, and its error now lists the fields that changed with their values.

### Documentation

- `AGENTS.md` requires the `codegraph-pre-merge` workflow for pull requests that change answers, resolution, indexing, caching, incremental updates, graph output, or a hot path; documentation-only, test-only, CI, release-tooling, and lockfile changes need `npm run check` and a diff read (#648).
- New page `docs/caching-and-graphs.md` describes the cache modes, the cache location and staleness, cache use per CLI command, MCP tool, and library entry point, and how each graph kind is built, updated, and read; the other pages link to it. It also corrects how `codegraph graph-delta` compares edges: it compares the edges of the last disk build with the working tree, and a Git range only selects files (#652).
- The documentation is published as a Starlight site on GitHub Pages, built from `README.md` and the top-level `docs/*.md` pages; the build fails on any internal link that does not resolve, and an unclosed code block in `docs/cli.md` is fixed (#653).

### Internal

- The CI source lane runs on macOS only for pushes to `main` and manual runs; pull requests run the Linux source lane only (#645).
- Disk-cache artifacts (the manifest `files`, the project snapshot `fileSignatures`, and the Bloom-filter file) are written in the deterministic project-file order, so a warm update writes the same order as a cold build (#647).

## [3.3.2] - 2026-12-01

### Changed

- Long-lived sessions (`createAgentSession()` and the MCP server) with a `memory` or `disk` cache now rebuild the detailed symbol graph incrementally after an edit when every indexed file is TypeScript, TSX, JavaScript, a Vue or Svelte component, or Python: only the files whose recorded inputs changed run again, and the result equals a full build of the same index. Once the session has built the graph in-process, the first `calls` or `rename_preview` after a one-file edit takes about 4.7-5.1 s instead of 14.7 s on Django and 1.1-1.5 s instead of 1.6 s on Hono (index update included); the first build after the process starts or loads `detailed-symbol-graph.bin` is still a full one. The kept per-file parts cost about 50-60 MiB of memory on Django for the session's lifetime, and `cache: "off"` sessions and one-shot CLI commands keep and record nothing. Projects with files in other languages, a changed project manifest or `codegraph.config.json`, and any other doubt still rebuild in full.

### Security

- The lockfile resolves `cross-spawn` to 7.1.2, which fixes advisory [GHSA-ghv9-86vm-4v8m](https://github.com/advisories/GHSA-ghv9-86vm-4v8m) (command injection on Windows when spawning batch files). Codegraph reaches it through the Model Context Protocol SDK packages.

### Internal

- Each detailed graph file unit records the keys it read, and the debug-only `CODEGRAPH_DEBUG_DETAILED_GRAPH_SHADOW_COMPARE=1` switch compares an incremental build with the full build in sessions that have a cache; the session still serves the full build. `npm run graph-deps:check` (in `npm run check`) fails on any per-index cache, global table, or disk read that registers no dependency key (#642).

## [3.3.1] - 2026-11-30

### Changed

- Refreshing an agent session (`createAgentSession`, including the MCP server's file watcher, freshness checks, and `refresh_index`) or a library session (`createCodeReviewSession`) after an edit reuses the previous index's syntax data for unchanged files instead of parsing them again. The new index takes over the compact syntax data and source fingerprints of files whose path, language, and content signature are unchanged, and their scope indexes, with the trees that hold them, while their imports after star expansion and C# global usings are unchanged too. Only syntax data whose source matches the content signature that the index recorded is reused. The session holds these views, up to the query-cache budget, from `invalidate()` until the next build: on a 515-file TypeScript project, about 37 MiB of heap while idle after an invalidate and about 18 MiB in steady state. On a 3,487-file Python project, the detailed symbol graph rebuild after a one-file edit took 10.0 s instead of 14.5 s, and 50 reference lookups after the refresh took 1.1 s instead of 4.3 s.
- Loading a disk-cached index (one-shot CLI queries, `codegraph sync`, agent and MCP sessions, and the `buildProjectIndexIncremental` and cached `buildProjectIndex` library functions) resolves and confines each stored file path once per cache artifact (manifest, snapshot, module rows) instead of once for every symbol, import, re-export, and file edge that repeats it; the loaded index and every answer are unchanged. On a 3,487-file Python project a no-change update took 1.0 s instead of 1.7 s (1.3 s of CPU instead of 2.1 s), and on a 2,525-file C# project 0.47 s instead of 0.75 s.
- On Windows with a local project root, MCP servers skip the per-call freshness check (a Git listing plus a stat of every indexed file) while the file watcher reports no change since the last check or rebuild found the index current; an event for an indexed file whose size and modification time are unchanged, such as a read that updated its last-access time, does not count. A change the watcher cannot see, such as Git's own state, an ignore file outside the project, configuration reached through a link, an edit through a hard link, or a same-size write through a handle that stays open, can go unnoticed for up to one minute, after which the check runs again. Other platforms, network and WSL paths, `discovery.includeGlobs`, and projects whose indexed files are reached through symlinks or junctions keep checking on every call. In 20-call sessions over files unread for an hour, the server ran the check 3 times instead of 20 and started 24 Git processes instead of 160; CPU fell from 20.8 s to 6.8 s on a 3,487-file Python project and from 3.4 s to 1.2-1.5 s on a 513-file TypeScript project.
- Go-to-definition, references, rename previews, and detailed symbol graphs (`codegraph goto`, `codegraph refs`, `codegraph rename-preview`, `codegraph graph --symbols-detailed`, the MCP `goto`, `refs`, and `rename_preview` tools, and the `goToDefinition`, `findReferences`, and `buildSymbolGraphDetailed` library functions) look up a file's own exported names and its star-import targets in tables built once per module instead of scanning every export and a long import list for each name, and check identifiers for non-ASCII characters without decoding code points; answers are unchanged. On a 3,487-file Python project a detailed symbol graph took 12-21% less time and 15 rename previews 14-15% less (two paired five-round sessions), for 0.66 MiB more retained heap.
- Index builds and updates (`codegraph init`, `codegraph index`, `codegraph sync`, agent sessions, and the `buildProjectIndex` and `buildProjectIndexIncremental` library functions) take the files of nested C#, Java, Kotlin, and PHP project directories, Composer autoload directories, and the C++ module scan from the build's own Git listing instead of starting Git for each directory: a cold build of a 2,525-file C# project with 145 project directories started 8 Git processes instead of 1,166 and took 6.9 s instead of 15.3 s (median of five runs), and an update after a one-file edit started 13 instead of 27. Git still lists a directory itself when Git ignores it or nothing below it is listed, when it or a directory between it and the project root holds a `.git` entry (nested repository, submodule, or linked worktree), when the repository has submodules, when it is on another file system than the project root, when `GIT_DIR`, `GIT_WORK_TREE`, or `GIT_CEILING_DIRECTORIES` is set, when the listing, the project root, or the disk spell it differently, when the build has not listed the project root, or when any tracked directory has been replaced by a symbolic link.
- Index builds of Python projects (`codegraph init`, `codegraph index`, `codegraph sync`, and the `buildProjectIndex` and `buildProjectIndexIncremental` library functions) resolve each imported module once per importing directory, list each package directory once to find submodules, and read each package `__init__.py` once, instead of repeating that work for every import statement; import bindings and answers are unchanged. A cold build of a 3,487-file Python project made 922 `statSync` and 158 `readdirSync` calls instead of 15,993 and 8,212 and took 10.7 s instead of 14.1 s with one native worker. An update after an edit to that project's top-level package `__init__.py` took 13.8 s instead of 17.1 s.
- The disk search sidecar behind `codegraph search`, `codegraph explore`, and the MCP `search` and `explore` tools stores each file's chunk text as one compressed block instead of compressing every chunk separately, and `text` and `hybrid` searches decompress chunk text only for the snippets of the results they return, not for every candidate; results are unchanged. Preparing the sidecar for a 3,487-file Python project took 8.2 s of CPU instead of 24.8 s and peaked at 0.5 GiB of RSS instead of 3.1 GiB (a 2,505-file C# project: 5.3 s instead of 36.1 s, and 0.4 GiB instead of 5.3 GiB). A search on those projects decoded the text of 18 to 45 chunks on average instead of 1,600 to 2,100 and used about a third less CPU. The sidecar schema is now version 5, so a sidecar written by an earlier version is emptied on first use and rebuilt from source once.
- `codegraph symbols`, the MCP `workspace_symbols` tool, and the `queryWorkspaceSymbols` and `workspaceSymbols` library functions derive each symbol's display path, exported name, and lowercase names once per index instead of on every query, and build matches only for the results they return; results are unchanged. On a 3,487-file Python project a repeated query took about 11 ms of CPU instead of 585 ms, and the first query of an index 282 ms instead of 1,031 ms. In one session, 200 queries raised peak RSS by 15 MiB instead of 766 MiB, because a query no longer allocates an object and several strings for every indexed symbol. Each call now returns new match objects, so changing a returned import alias no longer changes later answers.

### Fixed

- Detailed symbol graphs (`codegraph graph --symbols-detailed`, `codegraph callers`, `codegraph callees`, the MCP `calls` tool, and the `buildSymbolGraphDetailed` library function) no longer depend on file order for a member call through a `typeof import()` binding to another file's function-valued constant (`export const helper = () => 1`): the call gets no `calls` edge, where before it got one only when the constant's file sorted before the caller's.
- Warm Python builds (`codegraph index`, `codegraph sync`, agent sessions, and the `buildProjectIndexIncremental` and cached `buildProjectIndex` library functions) now rebind a `from pkg import name` import the way a cold build does after the submodule or namespace package directory it bound is deleted, after a module is added to a namespace package, and after `pkg/__init__.py` gains or loses the attribute `name`. Before, until the importer itself changed, a disk-cache update kept its bindings to deleted submodules, disk-cache builds missed modules added to a namespace package, and memory-cache updates and cached full builds kept the submodule after the initializer defined the attribute. In any language, a disk-cache update now also re-resolves an importer that reached a deleted file only through an import binding, not a dependency edge.
- Warm builds (`codegraph index`, `codegraph sync`, agent sessions, and the `buildProjectIndexIncremental` and cached `buildProjectIndex` library functions) no longer fail with `TypeError: Cannot add property ..., object is not extensible` after a PHP file listed in Composer `autoload.files` gains a function, and star imports (Python `from pkg import *`, Composer `autoload.files`, C includes, JVM and C# wildcards) bind the names their targets export at that build. Before, a memory-cache build kept names a target no longer exported and appended new ones out of order. Disk-cache builds now re-resolve a CommonJS `require` in a TypeScript file once the file it names is added, and every warm build extracts again the PHP files a composer.json governs once a file its `autoload.files` lists is added or restored.

### Security

- The production audit no longer carries the picomatch exception, because GitHub withdrew advisory GHSA-fc5q-39xc-vjpf as not a security issue.

### Documentation

- Installation, platform, native addon, CPU baseline, and `codegraph doctor` guidance now lives in `docs/installation.md`, and `README.md`, `docs/cli.md`, and `PUBLISHING.md` link to it instead of repeating it. Each language limit now appears once in `docs/language-parity.md`, and `docs/scenario-catalog.md` keeps the fixture inventory (#621).
- `docs/plans/2026-11-27-performance-roi.md` ranks the performance opportunities in indexing, incremental updates, queries, graph builds, and long-session memory, and `scripts/benchmarks/profile-operation.mjs`, `summarize-profile.mjs`, and `worker-cpu-profile.mjs` record the CPU time, wall time, file system and Git calls, and memory of one operation run in a fresh process (#625).

### Internal

- Test files share the `mkTmpDir` helper from `tests/helpers/filesystem.ts` and the sample-index builders `createTestIndexFromPath` and `createTestIndexFromFiles` from `tests/test-utils.ts` instead of repeating them; no source file and no test count changes (#622).
- Named and import arbitration (`resolveNamedDefinition`) and the graph import-target rules read language-owned stages and graph rows instead of inline language checks; answers and graphs are unchanged (#623).
- Member-access traversal, hierarchy walks, receiver construction, and target-member proof read behavior-named fields of each language's member policy instead of inline language checks; answers and graphs are unchanged (#624).
- The detailed symbol graph reads language rules from graph rows and member-policy fields selected once per module instead of 87 inline language checks; answers and graphs are unchanged (#626).
- Positioned navigation, reference collection, and impact call binding read language rules from language rows, so no inline language-identity check is left in shared source and `npm run language-checks:check` rejects a new one; answers are unchanged (#628).
- `CODEGRAPH_DEBUG_DETAILED_GRAPH_TIMINGS` and `CODEGRAPH_DEBUG_EXPORT_CUTS` are debug-only switches, off by default, that record the time of each detailed graph stage and the star-export cycle cuts, and `docs/plans/2026-11-28-incremental-detailed-graph.md` records the design of the incremental detailed graph (#634).
- The detailed symbol graph is built from per-file units that an assembly step replays in index file order before the unchanged global phase; answers, graphs, order, and stored formats are unchanged (#638).

## [3.3.0] - 2026-11-26

### Added

- `npm run bench:paired` compares eight operations across pinned real-project source families with balanced alternating base/head runs, fixed thread limits, equal-workload guards, contamination-aware paired verdicts, checkout/build provenance printed on stdout and saved in JSON, and optional operation CPU profiles. Regressions exit nonzero; noisy comparisons report `inconclusive`.

### Changed

- Caches written by earlier versions rebuild once after upgrading, because cache identities now come from per-change epoch records shared by the library, core package, and CLI.

### Fixed

- C# navigation, references, and rename previews distinguish anonymous-method parameters, deconstruction locals, and recursive-pattern designations from same-named outer declarations. Unparsed list and slice pattern names no longer prove a same-named outer binding.
- C# discard designations (typed `out int _`, deconstruction and pattern discards) are no longer indexed as locals and do not hide a same-named field `_` in references and rename previews; an untyped `out _` still names an in-scope `_`.
- C# operator and conversion-operator parameters now bind within their own function scopes, preserving member navigation and references through typed parameters.
- C# member reads and calls resolve through explicitly typed locals, parameters, and fields whatever their initializer, and positional record property references and rename previews include those reads. Nearer binders, including deconstruction locals and anonymous-method parameters, do not inherit an outer receiver's type.
- C# switch pattern and guard variables now stay within their switch section, while ordinary switch-block locals remain visible across sections and governing-expression variables retain their enclosing scope.
- `buildProjectIndex`, `buildProjectIndexIncremental`, and `listProjectFiles` order files, modules, and graph edges by file path, whatever found the files or whether a cache served them. A `memory` or `disk` build after an edit, delete, rename, or restore now matches a cold build of the same files; before, an updated `disk` index listed the changed files last, and a project found by a filesystem scan could list its files differently from run to run. Existing disk caches rebuild once after upgrading.
- Java switch labels no longer guess between a same-named constant field and a reachable enum constant when the subject's type is unproven: the label stays unresolved, and the references of both candidates, including an enum constant declared in another same-package file, report partial coverage with unsafe rename previews. Declared enum subjects still select their constants, and declared integral, `String`, and boxed selectors keep their constant-field targets.
- `findReferences`, rename previews, and CLI `refs` return `not_found` instead of a parser error for a JSON module target, including one reached through a JavaScript or TypeScript import, and MCP `refs` returns its normal empty result instead of an execution error. Go-to-definition still resolves the JSON module.
- Previously resolved relative JSON imports refresh their cached targets when a higher-priority ignored source appears, changes physical target, or disappears; content-only edits to that source do not re-extract its importers.
- Sorted results and cached representatives (references, rename edits, affected tests, discovered project files, graph output, and a Go package's entry file) use en-US collation instead of the process locale, so output under locales such as Czech, Slovak, Albanian, or Thai matches other systems; en-US output is unchanged.
- Repeated reference and rename lookups reuse identifier spellings within the query-cache memory budget, dropping spelling tables before parsed views and avoiding table construction without enough headroom. Shared member lookups reuse each module's normalized declaration names without changing navigation, coverage, or detailed graph answers.
- Vue and Svelte files with large scripts index faster without changing embedded stylesheet dependencies. Automatic native worker pools now scale with parse-miss source size, and high-concurrency builds no longer overflow small worker queues. `codegraph init` and Git-backed updates start fewer Git processes.
- MCP watchers keep watching through startup warmup and begin their full idle interval afterward. Server lifecycle and installer commands hold an operating-system file lock while they run, so commands in one environment never overlap and a killed holder, such as a forcibly terminated MCP discovery probe, releases it at once; holders in another environment (such as Windows and WSL sharing a project), with another state directory, or from an older version are recovered after their renewed lease expires. Busy errors name the lock file, the holder, and the remedy, and lock anchors live in the per-user Codegraph state directory, with lease-only coordination where an anchor cannot be opened.
- Lifecycle expiry verification remains compatible with filesystems whose inode identifiers change across a rename; published lease contents and modification time still must match.
- Warm builds refresh relative JSON imports after target changes, restore Bloom filters for reused modules, and recheck unresolved imports when a projection-limited file returns to an explicit file scope.
- Warm disk and memory builds reuse unchanged JSON candidate records, with shared-candidate checks linear in importer count. Missing or invalid records are rebuilt without re-extracting cached modules, while Vue and Svelte stylesheet imports retain their targets and no longer trigger repeated extraction when a same-stem JSON file exists.
- Incremental rebuild reports distinguish invalid JSON candidate records from graph option changes.
- Rust references and rename previews retain bare struct and enum return types. Bare record literals and return types no longer bind a same-named function.
- Java enum switch labels use declared enhanced-for and `instanceof` variables and enum-typed fields selected through `this` or a proven receiver. C# expression variables stay within their `foreach`, `while`, or switch-expression arm scopes; positional record properties reached through proven receivers are included in references and rename edits, with partial coverage for unproven reads. Swift tuple-pattern and enum-payload labels no longer become references or rename edits of same-named locals or parameters.
- C# typed tuple `foreach` variables and unbraced-body declarations no longer hide fields in the collection expression. Base-list and nested record positional properties retain their proven references; partial records, conditional member reads, and extended property patterns keep rename coverage conservative.
- Swift `while case` and tuple optional-binding labels no longer enter same-named local or parameter rename edits.
- C# positional properties are not synthesized when a record's base cannot be resolved. Rename previews reject independently renaming an interface member with project implementers or a member that implements its contract.
- C# private and ordinary static members remain independently renameable despite external bases; accessible instance members keep conservative interface checks. Rename previews also reject independently renaming proven abstract, virtual, and override member families, and overrides of unindexed base members including implicit `object` members.
- Incremental updates retain workspace manifest dependency edges; warm builds retain indexed JSON imports and JVM package facts after timestamp-only changes.
- Incremental and warm builds now retain the same dependency edges as cold builds when a file exceeds the native syntax projection limit, including embedded Vue and Svelte styles.
- Rust function references and rename previews include bare calls and value uses when a module, enum, trait, or record struct shares the name; namespace qualifiers remain separate. Tuple-struct patterns no longer shadow constructor calls. Swift tuple-expression and tuple-type labels are no longer references or rename edits of a same-named local or parameter; tuple-expression values still are.
- Go-to-definition returns `not_found` with the native node or depth projection limit instead of throwing. Find-references reports `parser_degraded` when an unprojectable file is a candidate or included in a receiver scan; same-language files, and JavaScript, TypeScript, TSX, Vue, and Svelte files across that family, are also candidates when their Bloom filters cannot rule out the name, an equivalent spelling, or an exported name. For an exported JavaScript-family definition, `import`, `require`, or `export` tokens also make an unprojectable file a candidate because it may use an alias; missing filters and unprobeable spellings remain candidates too. Tree-based go-to-definition still throws for other native parse failures and files over the native byte limit; the projection-limit failure is remembered for that content across queries and warm builds, and the limits are unchanged.
- Queries that encounter a file with a recorded projection-limit failure now check its content after a stat change, reporting a stale-source error only when the content changed. Timestamp-only changes are checked once and reuse the recorded failure.
- A build reuses one Git repository check and one repository-anchor lookup instead of repeating `rev-parse` and `.git` probes for the same root.
- C# query range variables bind within their query without becoming initializer members, and variables declared in outer-evaluated query sources remain visible in the enclosing scope. Pointer-shaped multiplication no longer creates phantom locals. Unresolved receiver selectors no longer make same-named ordinary parameter references partial; record positional parameters keep their property-reference safety checks.
- Java implicit lambda parameters bind within their lambdas without becoming initializer members, including varargs parameters. Proven enum switch labels resolve to the subject's enum constants rather than same-named parameters, and a negated pattern ternary's true branch can read a same-named field.
- Ruby receiver-qualified method selectors and C member/designated-initializer field names no longer count as references or rename edits of same-named local variables, parameters, or free functions. Rust qualified item names keep references and rename edits for functions, constants, and statics (`super::shared()`, `self::f()`, `crate::LIMIT`, `inner::K`, `Self::CONST`); only variable-like bindings are excluded at item-name segments, while namespace qualifiers reject value bindings. Swift call argument labels stay out of local references and rename edits, while their argument expressions and member receivers remain real reads.
- Java and C# member selectors no longer count as references of same-named locals or parameters. C# member and argument designators resolve through proven owners, and initializer-local `out` and pattern variables no longer leak into other members; unproven designators stay unresolved.
- C# callable parameter references include `nameof` uses in return and parameter attributes, and navigation and rename prefer the parameter over a same-named field. Rename previews include verbatim and formatting-character spellings of proven named arguments. Cross-file reference scans skip files without a possible named label before parsing them.
- Java annotation element names resolve to the annotation's own declared elements, and pattern variables bind inside proven `if` and switch-rule flow scopes rather than to same-named fields. Other flow shapes stay conservative without hiding fields outside a pattern's member, lambda, conditional operand, or positive-only `if` branch. Unresolved annotation keys, C# tuple labels, and explicit anonymous-property names do not make references of unrelated declarations partial.
- C# detailed graphs keep the `calls` edge of `T.Static()` when the calling type has a field, property, or local typed `T`, as go-to-definition and references already resolved it. A field, local, or parameter named like its own type (`Widget Widget`) still calls the instance method of that type.
- C# record positional parameters and C# 12 primary-constructor parameters, and Java record components, resolve inside their own type in go-to-definition, references, and call edges. Nearer binders and members take precedence; initializers and base-constructor arguments read the parameter, and an unproven designator or binder stays unresolved with partial coverage. A parameter named like its own type (`record R(Outer Outer)`) is not bound, so `Outer.Static`, nested types, and enum members keep reading the type. A base-constructor argument is no longer an `implements` edge.
- C# attribute names resolve to the class with the `Attribute` suffix (`[Marker]` and `[Marker()]` reach `MarkerAttribute`), and references of an attribute class include those uses. A name that matches an attribute class with and without the suffix is ambiguous unless written `@Marker` or `MarkerAttribute`; rename previews mark the suffix-less spelling unsafe.
- Swift protocol requirements are members of their protocol, so a bare name, an argument label, or a pattern or closure binding in another file no longer resolves to a requirement of the same spelling, and `findReferences` for a property requirement lists its uses through protocol-typed receivers. Members used inside an extension also see what the extended type inherits from its base class or refined protocols, and the members of `Q` (or of each protocol of `Q & R`) in `extension P where Self: Q`. A variadic parameter (`xs: Item...`) holds an array, so a member after it no longer resolves to a member of `Item`.
- Swift `previewRename` of a protocol property requirement now renames the property each conforming type declares (declared conformance, extensions, refining protocols) with its uses, and reports `safe: false` when a witness cannot be proven. Renaming a witness alone is unsafe, and a same-named property on a type that does not conform stays out.
- Swift `findReferences` and `previewRename` of a function, method, or initializer parameter no longer count the member after a dot that spells the same (`self.title = title`, `o.title`), so renaming the parameter leaves the property alone and the code still compiles. A requirement rename whose protocol has more conforming types than the walk lists now reports `safe: false` at once, instead of after finding the uses of the types it did list.
- TypeScript and TSX type parameters bind to their own declaration: a use inside a call or construct signature, method signature, function type, function, class, interface, or type alias resolves to its `<T>` instead of a same-named outer type, and references of that outer type exclude it. A value of the same spelling (`import * as R` beside `<R>`) still resolves to the value. Variance modifiers (`in T`, `out T`, `in out T`) parse as errors in the pinned grammar, and the parameter's real name still binds. Mapped-type keys (`[K in keyof T]`) and `infer` names are not modeled: with no outer type of that spelling they resolve to nothing, and with one the outer type answers for them.
- TypeScript, TSX, and JavaScript find-references finds a default-parameter or destructuring-default read (`a = K`), `type B = A`, a shorthand property use (`{ name }`) of an import, a name forwarded through `import { X } from "./x"; export { X }` barrels, and the alias token of `export { X as Y }`. JSDoc type references (`@param {X}`, `{@link X}`) are still not read as references. Rename previews of a name exported through such a barrel now include the importers' edits, and edit a shorthand property use (`{ X }`) as `{ X: Renamed }` so the property key stays. A rename through a default-import barrel (`import D from "./x"; export { D }`) stays unsafe, because the downstream names are the importers' own.
- The shared docstring collector no longer gives the next member or statement the docstring of a comment that ends the previous line of code (`other(): R // note`, `a(); // note`) in TypeScript, TSX, JavaScript (including TypeScript in Vue and Svelte), Java, C#, Kotlin, Rust, Go, Ruby, Zig, Python, C, C++, PHP, SCSS, and Terraform. A doc comment that runs up to its declaration on one line (`class K { /** doc */ m() {} }`) still documents it.
- Go-to-definition, find-references, and the detailed graph find the innermost scope around a name by searching the file's scopes in source order instead of testing every scope of the file for each name, and a TypeScript type parameter is recognised when a use needs it instead of being recorded on every binding. The detailed graph build of large TypeScript projects (Hono, Zod) is faster than before the type-parameter work, with identical answers.
- Swift go-to-definition, references, call edges, and impact again resolve a call on a concrete type to the witness or override when its parameter type spells an associated type, `Self`, or a generic parameter differently from the requirement or base member (`put(_ i: Int)` for `put(_ i: Item)`, `same(as other: V)` for `Self`, `add(_ x: Int)` for `Base<T>`, including an override in a further subclass). A same-name overload whose parameter type is a different concrete type still competes. A keyword in a declaration header, such as `func` next to `var count` and `func count(of:)`, names that declaration instead of a same-named property.
- Swift member lookup reuses shared-owner paths and extension constraints within an index instead of rebuilding them at every call site, without changing navigation, references, or detailed graph edges.
- Swift protocol witness rename previews now remain unsafe when the complete requirement or default linkage is unproven, and unrelated Swift calls no longer degrade other languages' reference coverage.
- Swift navigation, references, and detailed graphs now distinguish argument labels, resolve nested type constructions and protocol defaults, and honor private member visibility. Contextual enum cases and leading-dot static members (`OptionSet` constants, static functions and variables) resolve from declared types, `self`/`Self`, call parameters, returns, assignments, switch subjects, and comparisons when the context is proven. Calls with defaults before required parameters, trailing closures (also after `await`), or variadics keep their targets, a parameter list with a parse error never rejects its callable, a subscript is no longer a call edge, and a receiver spelled like its member (`lock.lock()`) adds no call edge to the receiver variable.
- Swift calls keep a lone same-name function or member as the target when its argument count or labels do not fit, through `self`, `super` (labels only), an implicit receiver, a typed value, or a type, whether it is declared on the receiver's type or inherited from a base class, so impact analysis still reports a changed signature or label rename. A wrong label rejects a candidate only when overloads at the nearest declaring level compete; when the labels fit none of them, the overload whose argument count fits is chosen, and the call stays unresolved when the count does not single one out. A leading-dot call (`.make(1)`) resolves to a static function or a function-valued variable, never to a variable that holds a value; a call edge to a property is recorded only when its declaration is a function type or closure; and a pattern, condition, or closure binding that a bare read may name no longer resolves to a same-named property or method.
- Swift conformances, inheritance clauses, and type annotations that name a type with extensions now resolve to the type's declaration, including a `private` or `fileprivate` type in its own file, instead of staying unresolved or naming an extension header. An extension header is no longer a member of its type, so the extended type's name inside its own extension no longer resolves to that header when the project does not declare the type.
- Ruby: `attr_reader`, `attr_writer`, and `attr_accessor` in a class or module body declare the methods `name` and `name=` at their symbol or string argument, so `goToDefinition`, `findReferences`, and detailed call edges reach them as they reach a `def`. A bare name or a `self.name` reaches a generated method only inside an instance method of its own class or module (including `def` inside ordinary blocks such as `class_eval` or `.each`), so a sibling class, a singleton method, a `class << self` body, a class body, a nested class, a reopened `class` body, and `Struct.new` / `Class.new` / `Module.new` / `Data.define` / `instance_eval` / foreign-receiver `class_eval` blocks in the same file never bind it, and a constant receiver (`Acc.name`, `Acc.name = value`) reaches none of them: a singleton `def self.name` of the same name does, through the constant and through `self` in a singleton method. A name that the method binds before the use is a local and hides the method: the name of a parameter of the method, a block, or a lambda; a pattern binding (`case ... in`, `value => pattern`, `value in pattern`); a named regexp capture; and the target of any assignment, `for`, or `rescue => name`. What a block or a lambda binds ends with it, so a use after it reaches the reader again. The later of a `def` and an `attr_*` of one name wins, as in Ruby: a `def` after the call replaces the generated method, and one before it is replaced by it for bare uses, `self.`, receiver calls, and call edges. `findReferences` on a generated method lists only proven receiver sites and reports the coverage a `def` of the same shape reports.
- Ruby: `self.name = value` and `object.name = value` call the writer `name=`, not the reader `name`, in navigation, references, and detailed call edges. A compound assignment (`+=`, `||=`) still names the reader.
- Ruby: `findReferences` finds the uses of methods named with `?` or `!` (`ready?`, `save!`). Before, the reference prefilter probed the whole spelling, which no file holds as one token, and skipped every file. `ready` and `ready?` stay distinct methods, and a caller that never requires the declaring file keeps `partial` coverage for them.
- Ruby: `attr_reader`, `attr_writer`, and `attr_accessor` under `private`, `protected`, or `public` (`private attr_reader :balance`) are indexed like unwrapped ones, so a bare `balance` reaches the accessor of its own class. A form the index cannot read (`memoize attr_reader :x`, `private attr_reader(*NAMES)`) defines nothing and leaves a bare name unresolved, never bound to a same-named method of another class.
- Ruby: a bare name reaches a method declared in a class or module only from that type, or from a type its superclasses and mixins connect to in the same file, so a method of an unrelated class in the file no longer binds it in go-to-definition, references, or the detailed graph. A method of the type around the use wins over one of a base, mixin, or includer declared later.
- Ruby: a class, module, or `class << self` body keeps its own local variables, and a `def` sees no local of the code around it, as in Ruby 3.3; blocks still close over the locals around them. A name the syntax binds as a local (multiple assignment, pattern, `rescue => e`, `for`, lambda parameter, named capture) is never a method.
- Ruby: the detailed graph records `calls` edges for calls nested in arguments, receivers, and blocks (`sink(tick())`, `[1].each { tick }`, `foo(Bar.new)`), and for a bare name that is no local (`sink(num)`, `puts num`, `[1].map { |q| q + num }`) when `self` has that method there. A name that a block parameter shadows stays a local read.
- Ruby: a rename preview of a reader is unsafe when a compound assignment (`item.total += 1`, `item.total ||= 2`) also calls a writer that the rename leaves behind. An `attr_accessor` rename stays unsafe, as its symbol declaration cannot be edited as text.
- Ruby: methods of a type that a block builds (`Base = Struct.new(:a) do ... end`, `Class.new`, `Module.new`) belong to the constant, so a subclass, an includer, or the block itself reaches them by bare name and an unrelated class of the same method names does not. A `def object.name` with a receiver other than `self` or the enclosing constant is a method of that object: a bare call inside it records no edge. A bare call of a module's method records an edge only from a type that includes or extends that module, or from a top-level `def` of a file that includes it at the top level; a top-level `def` of another file stays reachable. A bare method name used as a call receiver (`lines.sum`, `items.each { }`) records the call, and a call that depends on `self` (a bare name, `self.x`) inside the block of a receiverless call whose method the file does not show to yield (`mock_app do ... end`) records no edge, since the block may run with another `self`. A call on a constant, a local, or another call (`Tool.make`, `Widget.new`) is still recorded there, and a method of the file that yields, or takes a `&block` it does not evaluate, keeps `self`. `c0&mask`, `c0 -c1`, and `c0 [1]` read the local `c0` when one is bound before, as in Ruby, in go-to-definition.
- `codegraph init` and `codegraph sync --init` in a Git subdirectory warm the same cache that later commands reuse, without leaving an unused cache namespace at the repository root.
- TypeScript, TSX, and JavaScript private class names now resolve lexically in navigation, references, and detailed call edges, including nested classes, overloads, and brand checks. Rename previews require the `#` prefix and report private-name collisions and capture.
- C# global namespace, alias, and static usings now apply across their nearest project in navigation, references, and detailed graphs, including literal project and Directory.Build.props `Using` items with XML preambles or child metadata. Using-only edits retain source modules, with shared compilation lookup indexes and stat-validated metadata snapshots. C# and Java record-body members stay out of namespace/package exports.
- The MCP HTTP server now requires `@hono/node-server` 2.1.6 or later, which fixes a process crash on a reset socket during a WebSocket upgrade (GHSA-qv5m-9pm6-hqp3) and backslash path parsing that could bypass path-based access control at a reverse proxy (GHSA-jpvv-r467-5p4w).
- The MCP HTTP server now requires `hono` 4.13.16 or later, which fixes middleware bypasses through `mount()` and the RegExp router (GHSA-4m76-xfj5-7975, GHSA-h7mg-cq63-vhpq), a `csrf()` gap for hyperlink-auditing requests (GHSA-46wx-v44x-9hh2), skipped `multipart/form-data` validation (GHSA-4h7h-rv7c-7m2v), and unescaped closing tags in the `css` helper (GHSA-3gg2-335m-rxc6).
- TypeScript and TSX now parse adjacent generic call signatures without semicolons, so a later type alias resolves in go-to-definition and references instead of disappearing under a parse error. Split generic methods, including optional/modified signatures and decorated or static class methods, keep their callable identity and argument counts instead of selecting an inherited namesake or becoming a field; construct signatures and invalid class-method modifiers are not recovered as methods. Cross-file navigation, references, detailed calls, and rename edits retain the own declaration; interface rename previews remain safe, while class recovery keeps references partial and rename unsafe because of a missing-name parse error. Ordinary property signatures are unchanged, and both cached indexes and search-sidecar chunks rebuild with the pinned grammar.
- Parse-recovery declarations with missing names no longer produce empty-named symbols.
- PHP function and method calls ignore declaration letter case, namespaced class uses choose the right class, `parent::` calls reach ancestor methods, and using classes resolve ordinary trait methods and uniquely composed promoted properties. Full-project `use` declarations retain their imported targets. Abstract trait requirements defer to concrete class or parent methods; adapted trait calls cannot fall through to a same-named inherited method. Multiply used trait properties stay conservative.
- PHP adapted trait uses retain their hierarchy and unaffected methods, including in subclasses and `parent::` calls. Unproven adaptations keep inherited-decoy renames unsafe, and trait-body calls to abstract methods retain matching navigation, reference, and call-graph targets.
- PHP navigation, references, and call edges select a method a class gets through a nested trait (a trait that uses another trait, at any depth) over an inherited method of the same name, as PHP does: the class's own method, then the methods of its traits, a trait's own method before the traits it uses, then inherited methods. This holds through `$this`, `self::`, `static::`, `parent::`, constructed receivers, and type names. When a class composes a trait that no indexed declaration names, such as a vendor trait, a name that the indexed traits do not declare stays unresolved, with the reference coverage reason `unindexed_trait`, instead of selecting an inherited method. A method named like its class or a composed trait (`$this->deep()` inside `class Deep`) is no longer hidden by the declaration of that class or trait.
- PHP constant reads resolve in PHP's namespace order: the current namespace and then the global namespace for an unqualified name, with no fallback for `\NAME`, `namespace\NAME`, or a qualified name. Reads in other files, in parameter defaults, and through `use const` resolve, a same-named constant of an unrelated namespace is never chosen, `findReferences` lists the reads, and `findUnusedExports` no longer reports a used constant. Several constants that compete for one read leave it unresolved with partial reference coverage, so none of them is reported unused.
- `findReferences` and rename previews scan a document once per requested name instead of once per unresolved import, so references to short names in minified scripts that HTML pages load (for example jQuery in generated documentation) are about seven times faster, with identical results and coverage.
- Native x86-64 addons no longer require AVX2: parser C/C++ code targets the x86-64/SSE2 baseline, and release checks reject instructions above that baseline and uninspectable IR/LTO objects. PR CI also exercises parsing and queries on an emulated SandyBridge CPU. Shipping this fix requires a new native addon release.
- Ruby method references exclude alias destinations. A destination that replaces an existing method keeps that method's references partial and its rename preview unsafe.
- Ruby bare calls in class and module bodies select the proven singleton method rather than a same-named instance method, including when declarations occur in a different source order.
- Ruby local-variable references and rename previews include command-shaped operand reads such as `total -1`, `total -x`, `total &mask`, `total *scale`, and `total [1]`. Explicit method calls remain separate, and unmodeled operand binders keep reference coverage partial and rename previews unsafe.
- Ruby instance calls on a fresh constructor result (`Svc.new.run`, `item = Svc.new; item.run`, and `self.run` in an instance method) resolve in classes that also declare class methods (`def self.other`), where they were unresolved while the method's references claimed to be complete. Where the file shows a `new` of the class's own or of a superclass (`def self.new`, `alias_method :new, :build`, `define_singleton_method(:new)`), which may return another object, the call stays unresolved and the method's references are partial.
- Ruby calls through a type name (`Square.new`, `Right.make`) no longer reach a class method of a sibling class or a subclass, and bare calls no longer reach a sibling class's method, in navigation, references, and rename previews. A base class still reaches a method its subclass declares by bare name, and a mixin one of another mixin of the same class.
- Ruby generated readers resolve explicit calls inside their declaring class even when a local or parameter has the same name. Unproven receivers retain partial reference coverage.
- Ruby calls with parentheses or explicit arguments no longer bind to same-named method or block parameters. Bare parameter reads and operator expressions retain their own reference family.
- Ruby `initialize` references are partial and its rename preview is unsafe, since `new` and `super` call it without naming it.
- Ruby arrow-lambda parameters that shadow an outer local no longer make its reads resolve to that local; references report partial coverage and rename previews stay unsafe.
- Ruby `goToDefinition`, `findReferences`, and rename previews include literal method names in same-owner visibility, alias, and method-definition calls, and rename edits preserve symbol colons. Unproven reflective calls, strings, interpolated names, symbol arrays, and splatted arguments keep reference coverage partial and rename previews unsafe.
- Ruby local reads after a same-named top-level method definition resolve to the local in navigation, references, and rename previews; a bare read inside a method without a nearer local still resolves to the method.
- Ruby optional and keyword parameter defaults read their expressions instead of declaring their identifiers as extra parameters. Navigation, references, rename previews, and call edges now retain the earlier parameters and methods those defaults actually use.
- Each `def` token of a redefined Ruby method names its own definition, and the token of `def name=` names that writer rather than a reader `def name`, so references and rename previews no longer mix the declarations. Calls through a type name reach its last class method of that name (or a class-body local's same-named singleton method). In a class whose file declares it and its whole heritage, and that no other file opens and the file does not show sharing its levels, bare calls in method bodies and in blocks that keep `self` reach only a method of their own `self` level. Where code runs between two same-level definitions, both keep partial references and an unsafe rename preview.
- Ruby references of a method defined on an object from outside a class body (`def Foo.bar`, `def klass.bar`) now include its direct receiver calls (`Foo.bar`), also from other files, and module singleton methods (`def self.x` in a module) list the qualified calls and visibility symbols that name them while keeping partial coverage. A call through a subclass (`Sub.bar`) is still not listed. A call on an untyped local (`o.greet` after `def o.greet`) leaves those references partial, and a class method that the file also defines from outside its body (`def self.bar` beside `def Foo.bar`) keeps partial references and an unsafe rename preview.
- The detailed graph records a `calls` edge for a qualified Ruby call of a module method that the module hands to itself in the same file (`module_function`, `extend self`), such as `Tools.calculate` in a parameter default, matching `goToDefinition`. It records none where the module has its own method of that name, makes it private with `private_class_method`, or is opened in another file.
- Ruby methods in nested modules retain partial reference coverage and unsafe rename previews when an untyped block parameter may call them, even where their member classification is unavailable.
- Unresolved explicit receiver calls that may name a Ruby top-level method now keep its references partial and its rename preview unsafe, instead of silently omitting the call from complete coverage.
- Ruby calls on another constant, such as `DontCall.new` inside a class or module that defines `self.new`, no longer resolve to the enclosing type's singleton method in navigation, references, and rename previews. They reach that constant's own method (including `def Foo.bar` or a `def` in `class << Foo` outside its body), a body reopening it, or a superclass or mixin the file gives it, and otherwise stay unresolved.
- Ruby qualified method calls no longer resolve to class-body locals. Calls without a proven method target remain unresolved with partial method reference coverage, while the unrelated local keeps its own references and rename edits.
- Ruby locals whose reassignments are split across reference families retain partial coverage and unsafe rename previews, including captured block assignments without conflating unrelated block-local variables.
- Ruby named regex captures that reassign an indexed local keep that local's reference coverage partial and rename preview unsafe. Captures in unrelated methods or shadowing block scopes do not affect the local.
- A Ruby method redefined in a reopened body of the same class in one file now follows the redefinition rule: when code runs between the definitions, both have partial references and an unsafe rename preview, and a call in a method body resolves to the later definition when it replaces the first before any code runs. A body opened under a condition (`class C ... end if ready?`) is not treated as part of the class, and a method it redefines keeps partial references.
- Ruby bare calls in a `class << self` body no longer resolve to the class's own singleton methods, which that body cannot call. A top-level, base-class, or mixin method that such a call, or an unproven class-body call, may still reach keeps partial references and an unsafe rename preview.
- Ruby module singleton methods (`def self.x` inside a module) report partial reference coverage and unsafe rename previews instead of complete coverage that omitted qualified calls such as `Mod.x` and visibility symbols such as `private_class_method :x`.
- A Ruby call through a type name (`Foo.baz`) now selects the method that type reaches when its file has several same-named methods (`class << Foo; def baz` beside another class's `def self.baz`), where it was unresolved while the method's references claimed to be complete. It no longer resolves to an instance method of a class, which only its instances run, unless the class may answer the call with it (a superclass or mixin the file does not declare, `method_missing`, or a `class << self` call naming the method), nor to a top-level `def self.baz`.
- A `disk` update or warm full rebuild now lists the files a symlink reaches as a cold build does: files added, removed, or restored below a symlinked directory, a link whose target was deleted, restored, or retargeted inside or outside the project root, and a link that returns after its target was missing. Before, an update kept a module whose link target was gone, missed files added below a link, and a warm full build could miss a link that was removed and restored. A session update no longer fails with `Incremental file is outside project root` after a link is retargeted outside the project, and a `--cache-strict` update drops a tracked or untracked file that became a link to a path outside it. Manifests record every symlink instead of a symlinked-directory hint, and existing disk caches rebuild once after upgrading.

### Security

- The production audit accepts `picomatch` advisory [GHSA-fc5q-39xc-vjpf](https://github.com/advisories/GHSA-fc5q-39xc-vjpf) until 2026-12-17. No patched `picomatch` release exists. Glob patterns from CLI flags, MCP arguments, and `codegraph.config.json` (which an indexed repository can supply) reach it directly and through `tinyglobby`, so a crafted pattern can make one index run or query spend excessive CPU. Tracked in [#582](https://github.com/lzehrung/codegraph/issues/582).

## [3.2.1] - 2026-11-11

### Added

- `codegraph uninit --purge` also removes the disk cache and server log. It refuses while a shared server is registered (run `codegraph server stop` first) or when run from inside `.codegraph/`, and lists paths it cannot remove. JSON `uninit` results add `removedEntries`.
- Purge only removes `<root>/.codegraph/`, leaving caches configured with `--cache-dir`, `CODEGRAPH_CACHE_DIR`, or the user cache location. Other projects' cache namespaces under this `.codegraph/cache/` are removed and rebuild on next use.

### Changed

- `codegraph init`, `status`, `sync`, and `uninit` without a path or `--root` use the nearest initialized parent directory, or the project that owns the `.codegraph/` directory or cache they run in. The search stops at a Git repository, home, or filesystem-root boundary. An inaccessible current directory reports an error and asks you to `cd` to the project directory.

## [3.2.0] - 2026-11-10

### Changed

- Cold C#, Java, and Kotlin builds reuse native worker extraction trees for namespace and package scans instead of parsing indexed files again on the main thread. Unindexed scan candidates use facts-only worker tasks.
- Kotlin detailed-graph builds reuse extension scope and receiver proofs and record trailing-lambda call shapes during collection, avoiding repeated candidate scans without changing resolved edges.
- The certified `release` workflow starts one empty job on every runner label it and `standalone-release` use before planning the release. A label GitHub has retired stops the run within minutes with an error naming the files to update, instead of failing one build while the other jobs run on. darwin-arm64 builds, smoke checks and funnels run on `macos-15`, since GitHub retired `macos-14`.

### Fixed

- Kotlin implicit receiver calls no longer fall back to a same-named global function when an extension applies. Single upper bounds and exact-type external receiver extensions retain their calls, and trailing lambdas exclude overloads with incompatible final parameters across navigation, references, and detailed graphs.
- Python annotated parameters retain calls to methods of a class in the same file, while shadowed imports and generic type parameters remain excluded.
- Native syntax lookups now select the node starting at a shared boundary instead of the preceding node that ends there, restoring go-to-definition, references, and detailed call edges for later members of minified JavaScript and TypeScript class expressions.
- Kotlin extension accessors no longer call a same-named non-invokable property or an extension on the wrong receiver type. Calls respect argument counts, and receiver type positions prefer a type declaration over a same-named factory, keeping navigation, references, and detailed call edges consistent.
- `findReferences` stays `partial` when a Kotlin class names its base through a qualified type (`class Q : Outer.Nested`) and calls `super` or an inherited member that `goToDefinition` cannot resolve. The omission proof no longer binds the qualifier `Outer` as the base, so the open call is not dropped from a `complete` result beside a resolved call in another class.
- A Kotlin function-type supertype (`class H : (Event) -> Unit`, `class S : suspend () -> Unit`) records no hierarchy edge. Its parameter and return types were read as supertypes, so `buildSymbolGraphDetailed` recorded `H -implements-> Event` and `implementations` of `Event` listed `H`; go-to-definition and the heritage proofs skip them too. A class that combines a function type with a real base class keeps its `extends` edge and `super` resolution; cached graphs rebuild.
- A Kotlin class that declares only secondary constructors (`class V : Base { constructor() : super(1) }`, common in Android views) records `extends` for its base class instead of `implements`, so `supertypes` reports the base as `extends` and `implementations` of a concrete base returns `unsupported_target` instead of listing the subclass. Such a bare entry is decided by the declaration it resolves to (a class `extends`, an interface `implements`); a typealias, a qualified name, or an unresolved base records no edge. `super.run()` in such a class now resolves in `goToDefinition`, `findReferences`, and `buildSymbolGraphDetailed` alike, and Kotlin `super` finds the base class wherever the base list names it (`class Y : Marker, Base()`), where references used to report complete coverage without that call.
- Ruby qualified namespace reopenings resolve their root before looking up nested bases. Python dotted imports respect the receiver's binding at each use, and imports in other functions no longer hide package-attribute references.
- A qualified base class resolves through its qualifier, never by its last name or by the qualifier itself. `class W(other.Base)` (Python), `class W < Other::Base` (Ruby), `class W: Other.Base` (Swift), `class W : Outer.Base()` (Kotlin), an embedded `other.Base` (Go), and `class W extends ns.Base` (JavaScript) no longer add an edge to a same-named class beside them, to the module's first export, or to the enclosing enum or class, so `supertypes`, `findImplementations`, `goToDefinition` on `self.shared()`, `findReferences`, and call edges follow the real target. A qualifier no project file declares (`django.db.models.Model`, `ActiveRecord::Base`, `UIKit.UIView`) records no edge, and `goToDefinition` on the last name of a Ruby constant under an undeclared qualifier, or of a Swift type no nested declaration proves, reports `not_found` instead of binding a bare namesake. Python module attributes, Ruby constant paths, and Java and Kotlin bases reached through a package or an enclosing type (`extends other.Base`, `class W : Outer.Base()`) now count as known bases for member navigation, so `goToDefinition` on an inherited call and `findReferences` follow them instead of reporting complete coverage after dropping the call. A Ruby constant path is searched through the modules around the class, as Ruby does (`Inner::Base` inside `module Outer` finds `Outer::Inner::Base`, `::Base` is always the top-level class, and `self::Base` belongs to the enclosing module), and a Ruby superclass chosen by a ternary records no edge instead of binding one branch. A Swift base nested in an extension or a generic owner stays unproven in member navigation; older caches rebuild.
- A Python `import pkg.mod` binds the package `pkg`, so `pkg.helper()`, `pkg.Thing()`, and `class W(pkg.Base)` resolve in `pkg/__init__.py` and `pkg.mod.helper()` in the submodule. Every spelling read the leaf module `pkg/mod.py` before, so a name only the submodule declares (`pkg.mod_only()`) resolved and a name the package declares (`pkg.helper()`) bound the submodule's namesake. `goToDefinition`, `findReferences`, call edges, and base lists now agree; `pkg.mod_only()` is `not_found`, `pkg.sub.helper()` after `import pkg.sub.mod` reads `pkg/sub/__init__.py`, `pkg.mod` is the submodule even when `pkg/__init__.py` declares a `mod` of its own (the import rebinds that attribute), and a package without an `__init__.py` names only its submodules; older caches rebuild.
- A base-list entry that calls something (Python `class A(make_base())` or `Manager(BaseManager.from_queryset(QuerySet))`, Ruby `class A < Other.const_get(:Base)`, `Struct.new(...)`, or `Class.new(Base)`) records no edge from its callee chain or its arguments, and the heritage stays unproven (`partial` reference coverage), instead of binding the receiver or an argument as a base class.
- C# bare and dotted names follow enclosing-type and namespace lookup order, including nested types from other partial parts, project base classes, and `using static` directives. At each namespace level, its own members (the global namespace's types included) precede its usings, and a bare name never binds a generic type of that name. Ambiguous type roots stay unresolved with partial reference coverage and no false namespace reference or call edge, but an unprovable partial-part scan or an unreadable project file no longer unbinds ordinary type names. Aliases and `global::` qualification retain their targets.
- C# receiver types such as `Prompt<T>` and `Prompt<int>` bind the declaration with the matching generic arity. `goToDefinition` and `findReferences` retain their method and property uses consistently with detailed call edges; a bare name without type arguments still does not bind a generic-only type. A generic parameter list split from its declaration by preprocessor directives stays unresolved when the native grammar cannot read its arity.
- Kotlin callable references no longer pick a method when a same-named property could be referenced; `goToDefinition` reports `not_found` and `findReferences` reports partial coverage. Calls to a function-valued property beside a same-named method select the property when its declared function type or initializer proves the call, including in `buildSymbolGraphDetailed`; Java method references still select methods.

- `super`, `this`, and bare member calls inside a Java or PHP anonymous class, a Kotlin object expression, or a JavaScript or TypeScript class expression resolve through that body's own members and base type instead of the enclosing type's, so `super.read(...)` in `object : ForwardingSource(source) { ... }` reaches `ForwardingSource.read` in `goToDefinition`, `findReferences`, and `buildSymbolGraphDetailed`. The enclosing type's `super` still names its own base, and a name the body lacks continues to the enclosing type. Members declared in such a body no longer count as members of the enclosing type, so `registry.handle(...)` no longer binds to the `handle` of an anonymous object inside `Registry`. A JavaScript or TypeScript base named by a parameter (`(Base) => class extends Base { ... }`) is unproven instead of resolving to a same-named class, and class expressions gain the `calls` edges that goto already followed. When a Java, Kotlin, or C# type declares both a field or property and a method of one name, a call (`delegate().read(in)`) binds the method and a plain read (`delegate != null`, `this.size`) binds the field or property. Java method references (`this::size`) bind the method; Kotlin callable references remain ambiguous when both exist. Older caches rebuild.
- AngularJS `templateUrl`, controller, and dependency-injection graph edges now agree between cold builds, disk/memory incremental updates, and full `collectGraph` calls. Registration changes, deletions, and additions update unchanged references instead of leaving stale or external targets. Typed, optional, defaulted, and rest DI parameters use syntax names rather than annotation text; destructuring adds no injected name. Sources over the native 8 MiB parse limit retain string-based AngularJS edges even under workers but omit function-parameter injection names.

- `buildProjectIndexIncremental` and agent sessions now see the changes Git's diff omits: edits to, deletions of and reversions of tracked files flagged `assume-unchanged` or `skip-worktree`, including a flagged file that was absent from the index and later reappears, and a revert after the flag is cleared (`git sparse-checkout add` clears it, which now indexes the files it brings back); edits, deletions, additions and restorations of files inside a submodule, which a diff reports as one gitlink; and a case-only rename (`Foo.ts` to `foo.ts`, a directory, there and back, also inside a submodule, and a spelling that only the index changes after a branch switch or `git reset --hard`) on a case-insensitive file system, which no longer keeps the old spelling or both spellings in the cached index. Manifests record the flagged files from the update's own listing. Each Git signature now carries the file's raw size, so an eol-only rewrite that `core.autocrlf` or `text`/`eol` attributes make Git report clean no longer reuses a module or graph entry extracted from other bytes whenever an update compares signatures (memory caches always do); an eol-only rewrite of an otherwise unchanged file is still noticed only when that file changes again or on a cold build. A file that is not valid UTF-8 gets the same Git signature from `buildProjectIndexFromFiles` and the incremental builders, so they share cached modules. An update spawns no Git child beyond the one listing that already named the untracked files, and a dirty submodule adds up to three. Flags set in a submodule's own index are still not seen; `cache: "off"` and `cacheStrict` rebuild without these limits (see `docs/how-it-works.md`). Older caches rebuild.
- Kotlin extension-function bodies and parameter defaults, and extension-property accessors, resolve bare and `this` calls (`this@name` included) through their extension receiver before enclosing and file-level decoys. Receiver lookup also finds accessible extensions declared in other files, including imports and same-package peers, and keeps references and detailed call edges consistent. A plain property of the receiver that no call can invoke (`val size: Int`) passes the call to an extension of that name in scope on the receiver.
- A Kotlin bare call inside a lambda with an implicit receiver (`build { emit() }`, `x.apply { }`, `with(x) { }`, a `Builder.() -> Unit` parameter, also through a `typealias`) binds to a member of that receiver before a member of the enclosing type in `goToDefinition`, `findReferences`, and the detailed graph. `let`, `also`, `forEach`, a bare `run { }`, and `(T) -> R` parameters keep the enclosing member. When the receiver's members are unknown (the trailing lambda of an unresolved callee, an external receiver type, a supertype outside the project), a call that would bind to a type member has no target and its references are `partial`, which removes self-recursive edges from forwarding wrappers such as `delegate?.forward { flush() }`. An explicit `this.m()` inside such a lambda binds to the lambda's receiver, and `this@Owner.m()`, `this@build.m()`, and `this@label.m()` bind to the labeled type or lambda, instead of the enclosing type or `not_found`.
- Kotlin lambda receivers bind only what the call can reach and what the callee proves. A `private` member of another class, a `protected` member the calling class cannot reach, an extension that is not imported or in the package, a plain property a call cannot invoke (`val size: Int`), and any member of a nullable receiver (`Builder?.() -> Unit`) no longer bind ahead of the enclosing type's member. The trailing lambdas of `launch`, `async`, `runBlocking`, `withContext`, `flow`, `buildList`, `buildString`, `sequence`, `Runnable { }` and the other kotlinx.coroutines, standard library, and JDK SAM callees leave a name their receiver does not declare to the enclosing type, while a name it declares stays unproven. `execute { }` and `submit { }` take a plain lambda only on a proven JDK executor, a callee that `goToDefinition` cannot choose among (overloads, an extension on an implicit receiver) is decided by its same-named project declarations when they agree on the lambda's receiver, and `this@extensionFunction` names the extension's receiver type.
- A stray `$` before a keyword-prefixed name that continues with non-ASCII decimal digits (such as `$as` followed by Arabic-Indic digits) no longer stalls Kotlin indexing. Tree-sitter error recovery ran for 15 to 100 seconds on a 225-byte file and built a tree too large to project, so the file was not indexed; it now parses in milliseconds with one `ERROR`. Error recovery no longer reads the rest of a file as one token, so the declarations after a Kotlin syntax error are usually read and found by imports, navigation, and references: an error inside a function, class, or lambda body recovers there and leaves the file complete, only an `ERROR` at the top of the tree marks it incomplete, and any parse error keeps the references that scan it `partial`. An unterminated string still takes the rest of the file, and rare broken shapes, such as a deleted `)` or `}`, can recover fewer declarations than before while most recover more; cached index data of Kotlin files rebuilds once.
- A C#, Kotlin, Java, TypeScript, or Go interface that extends or embeds another interface records `extends`, never `implements`, so `implementations` of the parent returns the concrete types that implement the child and not the child interface, and `supertypes` lists the parent. Java and TypeScript interface `extends` lists, which recorded no edge, now record one, and receiver navigation, references, and call edges follow them, so `c.run()` on a child-interface receiver reaches the parent member instead of reporting complete references without it. A C# class, struct, or record names an interface declared in another file with `implements` (it read `extends`), and Kotlin interfaces are interface-kind graph symbols, so an interface nobody implements returns an empty `implementations` result instead of `unsupported_target`. A type's base clause is read from its own declaration, so an enclosing type no longer inherits a nested type's or an anonymous body's base clause or a call's arguments (a `super` call inside an anonymous object or class therefore stays unresolved), and a TypeScript namespace-qualified heritage type (`implements ns.Contract`) adds no edge instead of binding a same-named local; cached graphs rebuild.
- C# member lookup follows an interface's base interfaces again: `c.Run()` on an `IChild` receiver, or `this.Run()` in its default method, resolves to the `Run` that `IParent` declares instead of `not_found` while the detailed graph already recorded the call. A class still exposes only its base class chain, an overload that two base interfaces both declare stays ambiguous, and an interface's inherited member still cannot hide a `using` alias.
- Kotlin, C#, Go, Java, TypeScript, TSX, Rust, Swift, Python, and C++ no longer let a generic type parameter stand for a same-named class. `goToDefinition`, `findReferences`, and `buildSymbolGraphDetailed` resolve `val t = T(); t.hello()` to the imported class even when a function declares `<T>`, and a receiver typed by the type parameter gives no member target or call edge. Go receiver parameters and shared constraints (`func (b Box[T])`, `[K, V I]`) follow the same rule.
- C++ template parameters no longer hide a same-named class or value outside their `template_declaration`. Bare-name navigation and references bind type, constrained, defaulted, variadic, and non-type parameters inside the template and the enclosing name elsewhere, including C++ headers; an unnamed non-type parameter does not invent a declaration for its type, and an inner template-template parameter does not reach its containing class body. Template functions and types remain visible by their own names.
- `buildProjectIndexIncremental` detects tracked files restored to committed content and indexed edits reverted to `HEAD`, including alongside other edits or after a new commit. Git-backed updates reconcile manifest signatures with index blob ids without hashing unchanged files; restored import bindings and graph edges match cold builds on disk and memory caches.
- `buildProjectIndexIncremental` detects tracked files restored to committed content and indexed edits reverted to `HEAD`, including alongside other edits or after a new commit. Manifests retain previously dirty tracked paths so clean warm updates skip blob listings, while changed files reuse Git index blob ids without hashing unchanged files. Restored import bindings and graph edges match cold builds on disk and memory caches; older caches rebuild.
- `buildProjectIndexIncremental` detects ordinary tracked-file restorations and edits reverted to `HEAD`, including plan reuse, unborn repositories and explicit Git ranges. Direct disk/memory builds and whole-project agent sessions refresh restored modules and importers consistently with cold builds, even when every retained file changed. Manifests record discovery-matching dirty paths after file reads, against a commit or the empty tree; clean warm updates skip blob listings, unchanged staging avoids reparsing, and older caches rebuild. Remaining Git fast-path limits are documented in `docs/how-it-works.md`.
- `listChangedFiles` confines Git change paths to the requested project root, including nested roots and directory aliases. `buildGraphDelta` and CLI `graph-delta` include restored tracked files and newly untracked source files in their changed-file and own-edge results.
- PHP `use` imports no longer bind a plain, PSR-0, or PSR-4 path whose fully parsed file lacks the qualified declaration of the requested kind. Renaming a declaration away and back updates cold, disk, and memory indexes consistently; namespace-prefix aliases and fallback paths for unreadable, unparsed, or syntactically incomplete files remain supported across cache reloads. Declaration proof reuses each indexed file's native extraction or cached own-file facts and collects namespace regions in one tree pass instead of rescanning the root per declaration.
- Incremental indexing restores Java, Kotlin, C#, PHP, and C++ import bindings when an existing file declares their target again. Rechecks use newly declared names only, so body edits do not revisit unrelated external imports; navigation, references, and detailed graphs match cold builds.
- Kotlin and Java resolve qualified types and Kotlin qualified constructors to their proven declarations instead of same-named imports; value bindings no longer hide package-qualified types or Java constructor types. Kotlin detailed graphs retain imported extension-function alias uses on value receivers. C# qualified type uses no longer create a bare-import edge.
- Disk-cache `buildProjectIndexIncremental` and `buildGraphDelta` bind Java, Kotlin, C#, and C++ imports that a deleted or renamed duplicate declaration left ambiguous, and make them ambiguous again when the duplicate returns; PHP imports follow the first declaring file as a cold build does, including after a namespace-only move or a syntax-error change. Rechecks name only the declarations a build removed or added, so body edits still visit no importers; `goToDefinition`, `findReferences`, and `buildSymbolGraphDetailed` match cold and memory-cache builds, and caches rebuild.
- Incremental indexing rechecks Java and Kotlin imports when a file of their package gains or loses a top-level syntax error without changing any name, and re-resolves every unresolved import of a language group when a deleted declaration file has no cached module. The memory cache groups Java and Kotlin, so deleting a Java duplicate rebinds Kotlin importers. Known gaps are listed in `docs/language-parity.md`.
- Kotlin named imports resolve declarations in the default package and stay conservative beside unread files; Java cannot import from that package.
- C# member navigation and references resolve qualified declared and constructed receiver types, including `global::` and namespace aliases, consistently with detailed call edges; unrelated namespaces stay excluded. Nearer type roots never fall back to a global namespace namesake, and verbatim or keyword namespace roots follow C# identifier equality.
- C# detailed call graphs include static calls through lowercase and keyword-verbatim type aliases, while same-named parameters and locals keep their own receiver targets. Class and method type parameters also hide aliases; unproven constrained calls stay unresolved with partial reference coverage.
- C# type aliases treat `B` and `@B` as the same identifier in go-to-definition, references, and detailed graphs. Source spelling and ranges stay unchanged; unresolved aliases still block same-named imported types. Declared and constructed receiver proofs use the same identifier equality, preventing a verbatim value name from becoming a false static receiver.
- Kotlin quoted and plain identifiers resolve to the same declaration across package imports, navigation, references, and graph edges, including Java imports of Kotlin classes and declared or constructed receiver bindings. Value bindings do not hide type-position graph uses; shadowed aliases and inherited members do not create false import uses. Source spelling and binding ranges stay unchanged; caches rebuild.
- Swift extension headers resolve in the type namespace only: a header opens the indexed type and counts as one of its references, a same-named function or variable never binds it, and an unindexed type such as Foundation `URL` stays unresolved. Dotted owners such as `extension Outer.Inner` resolve their leading segment, while the unproven nested suffix leaves the nested type's references partial. Extension headers are no longer symbols: `workspace_symbols`, `search`, `explain`, `packet`, symbol and file listings, and handle lookups name the nominal type, a handle to a header is rejected as stale, and `rename-preview` never edits a header alone. Their members stay owned by the nominal type, and protocol-extension defaults remain callable through conforming types.
- Swift base clauses and extension conformances follow a typealias to the one class or protocol it provably names, so inheriting through an alias gives the aliased class its subtype, member navigation, `super` calls, and call edges, while an unproven alias (a generic specialization, nested type, or unindexed type) adds no edge. A concrete type adopting a protocol has an `implements` edge, and a protocol inheriting a protocol keeps `extends` in one file or across files; `implementations` of the inherited protocol return its conforming types, never the refining protocol. PHP interfaces that extend an interface get the same traversal.
- Swift references include same-spelled backtick-quoted receiver members instead of incorrectly reporting complete coverage without their uses.
- Swift constrained extensions share proven peers across quoted and plain identifier tokens in `where` clauses; navigation, references, and detailed call edges agree without combining different constraints. Detailed graph receiver scans avoid repeated language lookups when no Swift callable names are indexed.
- Swift backticks no longer change identifier identity: quoted and plain functions, types, imports, and members resolve across go-to-definition, complete references, and detailed call graphs without changing source spelling or ranges.
- C# `goToDefinition`, `findReferences`, `buildSymbolGraphDetailed`, `callers`, and `callees` exclude alias targets hidden by value bindings, including properties, lambda parameters, loop variables, and `out` declarations. Declaration names are not alias uses; type-only alias uses, scope exit, explicit namespace qualifiers, and proven typed receivers remain supported. Cached graphs rebuild.
- C# catch and `for` variables stop hiding aliases after their statement. Deconstructed `foreach` variables hide aliases only in the loop body, while lambda defaults and constant patterns retain their enclosing constant references.
- Kotlin type annotations and generic type arguments resolve imported types beside same-named parameters or locals without adding false value references. Kotlin type parameters now report symbol kind `type` (as C# and Go) and are visible only inside their own class, function, or type alias declaration, so they win over a same-named imported alias there and never hide same-named types elsewhere in the file.
- Kotlin type annotations and generic type arguments resolve imported types beside same-named parameters or locals without adding false value references. Class and function type parameters stay type bindings, so they still win over a same-named imported alias.
- C# `goToDefinition`, `findReferences`, `buildSymbolGraphDetailed`, `callers`, and `callees` bind enclosing project members before same-named `using` aliases, including partial parts and namespace-qualified bases. Bare calls select inherited overloads by argument count; type positions ignore value members but bind accessible inherited nested types. External bases preserve alias binding because their members are not indexed; unreadable project bases and incomplete partial types remain unresolved with partial coverage. Cached graphs rebuild.
- Python go-to-definition and references resolve a module-level use to the explicit import that a later same-named `def` replaces; star imports after the use do not change its target. An intervening star with unchecked forwarding of the requested name stays unresolved with partial reference coverage unless a later explicit import or proven star binding overrides it; unrelated imports in the star target do not hide the earlier binding. The later declaration still owns deferred function-body uses.
- Python default-argument calls resolve in their enclosing scope instead of becoming fictitious parameter declarations; same-named parameters keep only their body references. A redefined function's own default sees the earlier binding in its enclosing scope, while its body sees the new function.
- Python references exclude calls rebound by a later module import from the original local declaration. Reference lookup uses the same source-order and function-runtime binding decisions as go-to-definition.
- JVM package wildcard imports keep known file dependencies but no longer prove Kotlin calls or callable references while unread package declarations may add an overload or factory. Go-to-definition, references, detailed symbol edges, and rename previews agree; class type navigation and fully read packages remain supported.
- Incremental indexing and `buildGraphDelta` apply project discovery filters, including Git ignore rules, to changed and untracked Git files. Editing an ignored tracked file no longer adds it to the index or manifest; older contaminated caches rebuild. Graph deltas retain removed files and edges when a rename destination is ignored.
- C# alias and static-using type lookups stay partial beside oversized scan candidates with workers on or off, including ignored files and files outside an explicit index list. Cached results rebuild with the consistent source-size policy.
- Query-time syntax and scope caches are bounded; evicted views reuse retained native columns. Re-reading a previously queried file that changed or disappeared now reports that the project index needs rebuilding.
- Java and Kotlin imports stay external when a known JVM package does not declare the imported name, instead of guessing a same-named file by path. Java no longer creates a dependency on `Hidden.kt` for a Kotlin function named `Hidden` or a different declared type; declared types and nested-type imports still resolve.
- `buildSymbolGraphDetailed`, `callers`, and `callees` keep receiver proofs separate at each call site. A block, closure, or parameter that shadows a receiver no longer reuses another binding's type or adds a wrong call edge; cached graphs rebuild.
- Reference coverage reports affected files in deterministic path order.
- `goto`, `refs`, and `rename-preview` retain consumer sites through `export *` cycles regardless of module or lookup order. Named exports keep precedence, ambiguous re-exports cannot become unique through a sibling barrel, Python star re-exports keep the last import statement without reviving locals excluded by `__all__`, and C includes retain compatible function declarations. Cached graph artifacts rebuild.
- Python `goToDefinition` preserves import provenance instead of labeling cross-file import targets as exact local definitions.

## [3.1.3] - 2026-11-04

### Added

- MCP workspace routing: `codegraph mcp serve --root /path/to/workspace --workspace workspace.json` selects independent repositories without building a parent index. Search results keep project-qualified handles, deterministic project order, freshness, omissions and failures; dependency relationships require explicit configuration.

### Changed

- CLI stdio MCP clients reuse one compatible project owner, index, worker pool and watcher through the existing verified server lifecycle. Automatic owners use an available loopback port and exit after 30 inactive minutes; client disconnects and cancellations do not close another client's analysis state. Incompatible configuration, security policy or runtime code requires an explicit owner stop and reconnect.
- MCP checks non-Git parent roots before configuration loading or indexing. Multiple independent repositories require project selection or an explicit workspace; discovery-budget exhaustion reports unknown scope. Intentional broad-root indexing uses `--allow-parent-root`.

### Fixed

- MCP watching retires descendant handles after a parent directory disappears; queued edits still invalidate freshness, but retired handles cannot close or disable replacement watches. An older failed rebuild no longer consumes a newer edit burst's retry attempts.
- MCP bridges reject retargeted project aliases and revalidate captured owner endpoints after connection setup, before sending tool calls. Workspace routing retains and checks secondary alias paths after physical-project deduplication, rejects owners with a changed root, and preserves nested packet coverage and logical-root metadata.
- HTTP MCP shutdown closes keep-alive connections after their active responses finish, so health polling cannot hold `codegraph server stop` open.
- MCP root preflight recognizes Git checkouts directly inside pruned directory names such as `vendor`, without scanning their contents. Workspace errors retain owner compatibility reasons and recovery instructions while redacting filesystem paths.

## [3.1.2] - 2026-11-02

### Changed

- A cold index of a JavaScript or TypeScript project builds each file's module in the native worker that parsed it: imports (resolved later), locals and exports, parse error ranges, and edge specifiers come back as one compact record, and the main thread only resolves the distinct imports and finishes the module and its edges. The build keeps twice as many files in flight as there are workers unless `threads` is set, and `--report` counts worker-built files in `workerPool.moduleRecords`; files that need the main thread (such as a CommonJS `module.exports = { ...required }` spread) and incremental updates are indexed as before. On a 16,700-file project a cold build took 46 s instead of 111 s (main-thread CPU 36 s instead of 108 s; peak RSS 3.4 GB instead of 2.9 GB), and on an 11,700-file monorepo 8.4 s instead of 14.2 s. Modules, edges, module-cache rows, and manifest entries are unchanged.
- Incremental updates (`codegraph index`, `buildProjectIndexIncremental`, agent sessions) extract the importers of a changed file again only when its public surface changed: its exported names and kinds, its re-export sources, and, for a file with no exports, the names that a star import binds. A body or signature edit extracts only the edited file; before, every transitive importer extracted again (in a 16,700-file TypeScript project one body edit extracted 5,470 files and took 179 s; in this repository a single body edit extracted up to 447 files). An export change extracts the direct importers and the importers along a chain of re-exports, while the transitive importers of a changed C#, Java, Kotlin, PHP, C++, or Rust file, or a Python `__init__.py`, still extract again. `manifest.json` records each file's surface, and a manifest from an earlier version counts the first change to each file as a surface change. The index is the same as before.
- Update and warm-open runs no longer run `git hash-object` over every tracked file, which took 3 to 6 s in a 10,000 to 20,000-file project. Blob ids come from one `git ls-files` listing for the files that Git reports as unchanged, and only changed files are hashed; `--cache-strict` and `--cache-verify` still hash every file. A file that a Git clean filter rewrites (Git LFS, or a mixed line-ending file under `text=auto`) now carries its committed blob id, so it is extracted once more after upgrading.
- `findReferences`, `codegraph refs`, MCP `refs`, `previewRename`, and `codegraph rename-preview` choose the files they verify from the importers of each file, which every index build records, and from two tables that the first lookup of an index builds once: the modules that re-export each file, and the module list sorted once. Each lookup used to test every indexed module several times, so a definition that nothing imports cost a pass over the whole project. On a project of 16,700 files its first lookup took 1.0 s at the median before and 33 ms after, on 11,700 files 52 ms before and 0.9 ms after, and a session of 240 lookups on the larger project took 422 s before and 185 s after. A member lookup also no longer sorts and lists every file for its coverage. Results, coverage, and `maxReferences` truncation are unchanged, and an incremental update returns a new index that rebuilds the indexes.
- `search` in `symbol`, `path`, `hybrid`, and `graph` modes no longer rescans the project for every query. Names, paths, and docstrings are normalized once per snapshot, and only the best-ranked candidates of each source are built into results. On a project with 100,000 symbols a `symbol` search drops from about 1.1 s to under 10 ms and a `path` search from 7 ms to under 1 ms; on 11,700 files a `symbol` search drops from 2.6 s to under 10 ms. Rankings, scores, handles, and omission counts are unchanged.
- Text and hybrid `search` no longer scan chunk text for a term that spans word boundaries, and no longer repeat each match once per batch of 500 eligible files. Such a term is answered from a second trigram index over each chunk's text without spaces, and the terms of a pass are one lookup in it that runs once for the pass, not once per batch. Each batch is read with one statement that orders its chunks by file path and position, asks for no more than the candidate cap still leaves plus one row, and is not run again once the cap is decided, so a broad query reads about the cap and not every match; the candidate cap and omission counts are unchanged. A search that matches fewer than a third of the stored files reads only the rows of those files from the file table, not the whole table, which saves up to 4 ms on 11,700 files. The query-index sidecar (`search-v1.sqlite`) is now schema version 4: it is about 46% larger (43 MB more for 92,000 chunks) and takes about 20% more CPU time to build, and a version 3 sidecar is upgraded in place on first use from its stored text, without reading source files (3 s for 92,000 chunks, 30 s for 195,000). On a project with 11,700 files a `text` search drops from about 1.5 s to 0.6 s and a `hybrid` search from 3.4 s to 0.4 s; on 1,200 files, from 0.48 s to 0.18 s and from 1.7 s to 0.3 s.
- Resolving a portable symbol handle (`calls`, `callers`, `callees`, `goto` and `refs` by handle, `type_hierarchy`, `rename_preview`, `refactor_plan`) reads the definitions of the handle's file instead of every definition in the project, and the lookup is dropped with the snapshot after an edit. Handle resolution drops from about 1 ms (1,200 files) or 13 ms (11,700 files) to under 0.1 ms per call.
- MCP `refs` by a portable symbol handle no longer loads the detailed symbol graph or the duplicate analysis. It runs the reference search the full explanation ran and returns the same `references`, `limit`, `totalSeen`, `truncated`, `omitted`, and `referenceCoverage`; a stale handle, a SQL object, a file, or a bare name still takes the full explanation. The first call drops from about 10 s to 2.5 s on a project with 1,200 files and from 99 s to 2.5 s on one with 11,700; later calls drop from 90 ms to 11 ms and from 1.2 s to 5 ms.
- Repeated `findReferencesById`, `buildReviewReport`, and import-inclusive `workspaceSymbols` lookups reuse syntax-only parsed files across an index, including disk-cached indexes, without rerunning native extraction. `buildSymbolGraphDetailed`, `goToDefinition`, and `previewRename` share the same syntax tree even when the detailed graph or symbol search runs first. Re-export declarations are scanned once per parsed tree, scope occurrences are filtered once, and path normalization and identity memoization is bounded. Reference results are unchanged.
- `buildReviewReport`, `codegraph review`, MCP `review`, and `codegraph impact` find the callsites of a changed callable that has no known callers in one pass over the files, not one pass for each callable. A file whose identifier filter cannot hold the callee name is no longer parsed, every other file is parsed and walked once for all the callables that look at it, and the walk no longer creates a promise for each syntax node. Reports are unchanged.
- The duplicate-unit disk cache keeps a row limit that follows the project (at least 5,000 rows, two per indexed file, at most 100,000). A project with more than 5,000 files now gets a cache hit for every file on its next `review` or `duplicates` run, where a fixed 5,000-row limit evicted most of them each time, and a cached file's persisted paths are checked once per path, not once per unit. Targeted duplicate contexts (the duplicate tasks of `review`, `findDuplicateContext()`, and `findDuplicateContexts()`) check each unit against the targets once. On a project of 11,700 files, `review` took 56 s before and 9 s after for 5 modified files, and 144 s before and 33 s after for 20 added files, with identical reports; the first run after upgrading still recomputes the files the old cache had dropped.
- A cold `codegraph index` spends far less time on import resolution. A build now lists a directory once it probes it for more than a few names and answers file, directory, and real-path questions from the listing, as `stat` and `realpath` would on that volume (case rules and symbolic links included). It keeps one resolution for a repeated specifier instead of one per importing file, and takes the real paths of its confinement checks from the same cache. A cold index of an 11,700-file TypeScript monorepo took 19 s instead of 55 s, and one of a 16,700-file project 139 s instead of 301 s; blocking `statSync` calls fell from 836,299 to none and `realpath` calls from 686,823 to 22,572 on the larger project. Resolved targets are unchanged apart from the fix below.
- `codegraph artifact build` writes `graph.json` once and in pieces. `files`, `fileEdges`, `symbols`, and `symbolEdges` are at the top level only (`schemaVersion: 3`; version 2 repeated them under `graph`), which halves the file. `drift --base-artifact` reads versions 2 and 3 and, from version 3, only `files` and `fileEdges`, in pieces, so a baseline that one string or the heap cannot hold still loads; a previous `graph.json` is recognized by its `format` alone for `--force`. `graph.json`, `questions.json`, and `manifest.json` are each written to a temporary file and renamed over their path when complete (the SQLite database and the report are not), and a symbolic link at that path is replaced, not followed, as it is for the disk cache files. A failed build removes what it wrote, and the output directory when it created it, and reports `Failed to write <artifact>: ...` with the Node.js string limit when a string passed it; a file it cannot remove is listed in that error as `Not removed: <name> (<code>)` instead of being reported as removed. `graph --json` also writes in pieces: to `--output` through a temporary file that replaces a previous file only when the write is complete and keeps that file's permission bits on Linux and macOS, and to stdout one piece at a time, waiting for a consumer that reads slowly. A symbolic link at the output path stays, and the file it points to is replaced (a link with nothing at its end creates that file). A path that a rename cannot replace, or must not, is written in place: `/dev/null`, a FIFO, `\\.\NUL`, a Windows named pipe, and a descriptor path (`/dev/stdout`, `/dev/stderr`, `/dev/fd/N`, `/proc/self/fd/N`, also at the end of a link), so `--output /dev/stdout > graph.json` fills `graph.json` and `>>` adds to it.
- `callers` and `callees` (MCP `calls`; library `findCallers` and `findCallees`) accept `--depth` up to 15; the cap was 5. A result at depth 5 or less is unchanged. A deep request visits each symbol once, nearest level first, and `--limit` still bounds the output: the symbols beyond it are counted as omitted symbols (`omittedCounts.symbols` in JSON).
- The detailed symbol graph that `callers`, `callees`, `supertypes`, `subtypes`, `explain`, `packet get`, `rename-preview`, `refactor-plan`, and `artifact build` load is persisted as `detailed-symbol-graph.bin`, a compressed binary file of typed columns, in place of `detailed-symbol-graph.json`. Each file is stored once as a project-relative path and checked once on load, where the text file rebased and checked every symbol and edge, so a warm load takes 0.07 s on a project of 100,000 symbols (was 2.3 s) and 0.3 s on one of 220,000 (was 6.3 s), with about a quarter of the heap. A load no longer derives the base symbol graph again to compare it with the persisted graph; a checksum of the whole file, the project snapshot identity, the implementation fingerprint, and the check of every file still reject a damaged, stale, or foreign file, and a byte changed anywhere in the file, header included, is damage. The first run after an upgrade rebuilds the graph once and removes the old `.json` file.
- Native extraction compiles each language's Tree-sitter queries once per process and shares them across worker threads, where every worker compiled them itself and compiled each language's four extraction queries a second time as a merged query. The first C++ file no longer costs each of eight workers about 1.2 s of CPU (the process pays about 0.5 s once), and the TypeScript, JavaScript, and Python warm-up falls from about 0.1 s on every worker to about 0.03 s once. A cold index of a C++-heavy repository of about 1,800 files used 42% less CPU (46 s to 27 s) and finished about 10% sooner, while a TypeScript monorepo of about 11,700 files, bound by module resolution on the main thread, was unchanged; results are identical. Extraction calls pass the id of a query set registered once per language (`registerQuerySet` in `@lzehrung/codegraph-native`) instead of 5 to 22 KB of query text, and a native binary from before this change is reported unavailable with a reinstall hint.
- A cold `codegraph index` of a TypeScript or JavaScript project spends less main-thread time on each file. Import extraction scanned a file from its start to turn the UTF-8 byte offset of every import into a string index, a cost that grew with the file's length times its imports, and now converts through one table per source that a small cache of recent sources keeps. The CommonJS export recovery and the TypeScript `require()` supplement skip their text scans for a file that has no `exports` outside comments and strings, or no `require` at all. A cold index of a 16,700-file TypeScript project took 98 s instead of 134 s, and one of an 11,700-file monorepo of small files 18.3 s instead of 19.3 s (medians of three runs); cache entries, manifests, and edges are identical.

### Fixed

- Impact analysis now applies custom `severityWeights` to direct impacts as well as transitive ones. Direct references were always scored with the default weights.
- An `@use`, `@forward`, or `@import` in a Vue `<style lang="scss">` block that goes through a tsconfig `paths` alias (`@use "@scope/design-system/css/mixins"`) now has its file edge. The import resolution cache ignored the path aliases, so the same file and specifier resolved earlier without them, when the module's imports were read, decided the answer for the graph edge, and it stayed `external`. The cache now keeps the two apart; on a 27,000-file Vue and TypeScript monorepo 67 of 157,260 edges changed from external to the existing file. Caches built before this change are discarded.
- Go-to-definition, find-references, and the symbol graphs no longer grow without bound on a large project. `resolveExport` stored one cache entry for every module and name it was asked about, 99% of them "not exported here", so a dense monorepo build held 12.5 million entries (5 GB), a larger one ended with `Map maximum size exceeded`, and a long `refs` session added about 13,000 entries per query. A module with nothing under a name and no `export *` now answers without an entry, cache keys carry a short module id instead of the path, and a cache that reaches 524,288 entries is emptied between lookups. `refs` also skips its namespace-link pass when no module has `export * as name from`. Results are unchanged.
- `buildSymbolGraphDetailed` no longer ends with `Maximum call stack size exceeded` on a project with more than about 124,000 edges and a TypeScript overload group or a C or C++ prototype with its definition. The same call-argument spread is gone from the other lists that follow project or file size: syntax-node children, references, workspace-symbol candidates, document links, import and export lists, and `affected --stdin` file lists.
- `callers`, `callees`, `artifact build`, and agent sessions no longer exit with `Invalid string length` when the detailed symbol graph is large, and a persisted graph that cannot be written leaves no cache instead of failing the command.
- The detailed symbol graph of a very large project is persisted. At about 1.4 million symbols and 1.2 million edges its JSON text passed V8's string limit (about 536 million characters), the write failed without a message, and every `callers`, `callees`, and `explain` process rebuilt the graph, in about five minutes and 9 GB of heap. The binary file needs no such string: that graph persists in 19 MB, and a later process loads it in under 3 seconds.
- `findReferences`, `codegraph refs`, and the callsite hints of `buildReviewReport`, `codegraph review`, MCP `review`, and `codegraph impact` now find a call with a Unicode space or line separator between the callee and its arguments, such as `Api.helper` followed by U+00A0, U+2028, or U+3000 and then `("x")`, in a JavaScript, TypeScript, TSX, C#, or Swift file. The identifier filter that narrows the files to search stored the callee and the separator as one token, so a search for `helper` skipped the file. A filter now also holds the pieces of each token split at those separators, and filters cached by an earlier version are rebuilt on the next run.

## [3.1.1] - 2026-10-30

### Fixed

- Duplicates: `codegraph duplicates` no longer ends with `Map maximum size exceeded` or runs out of memory on a large monorepo whose files share many fingerprints. Fingerprint matching now counts the buckets each pair of units shares with one counter per unit, where it kept a table of every pair that shared a fingerprint, and candidate pairs are bounded by `--max-candidate-pairs` (default 2000000; `maxCandidatePairs` in `findDuplicates()`, `findDuplicateContext()`, and `findDuplicateContexts()`). Pairs are kept strongest evidence first, pairs that can never be scored (two units of one file in a cross-file run, or two that overlap) take no slot, and skipped ones are counted in `omittedCounts.candidatePairs` and `stats.candidatePairBudget`, with a partial-results note in pretty output. Cluster summaries are built once per clone family instead of once per group, which took minutes on a family of near-identical files, and the command now reports unit, candidate pair, scoring, and grouping progress on stderr and ends with its total elapsed time, where it reported only the index refresh.
- codegraph no longer opens console windows on Windows for its child processes: the git commands used by drift, impact, and review, and the browser launch of `codegraph viewer`, now run hidden.

## [3.1.0] - 2026-10-29

### Added

- SCSS Sass module navigation. `@use` (default namespace, `as`, and `as *`), `@forward` (`as prefix-*`, `show`, and `hide`), and legacy `@import` resolve `$variables`, mixins, functions, and `@extend` placeholders across files. `show` and `hide` list the exposed (prefixed) names, `@import` has no privacy. Variable, mixin, and function names treat `-` and `_` as one character; placeholder names and namespaces compare as written. A partial that an `@import` loads reads the scope of its importer, so its uses of the importer's variables, mixins, functions, and namespaces resolve. Parameters, loop variables, `using` parameters, and keyword-argument names are local (a parameter hides a member only after its own default value), and a variable that one file assigns again stays one variable. A custom property value is literal CSS, and the media query and `url(...)` interpolation of a CSS `@import` are read. `sass:` modules stay external. Reference coverage is `partial` for unreadable files, unresolved module URLs, Vue and Svelte style blocks that may load the module (also through a module that forwards it), ambiguous members (including a partial whose importers define the name differently, and a file of the same `@import` scope that declares the name again, and a file that assigns a variable that its `@use ... as *` module also declares), `@import`s nested in a rule (Sass declares their members in that block only), and `meta.load-css` / `meta.get-function` / `meta.get-mixin` / `meta.module-variables` / `meta.module-functions` / `meta.module-mixins` (also with `_` in the name). A placeholder resolves wherever its rule sits (a media query, another rule, a mixin body), and a file that declares one name more than once has one placeholder. Rename preview edits only the member name. It reports `name_collision` when a scope that sees the member already uses the new name (under every forward prefix, for a placeholder in every file that can extend it, for a block variable with `-` and `_` as one character, and for a private name that takes a public name, in the scopes that then see it), `shadowing` when a local variable would capture a bare use, and `invalid_identifier` when a new name that starts with `-` or `_` would hide the member from a use through `@use` or `@forward`, or when a `@forward` `hide` list names the new name.
- MCP file watcher. `codegraph mcp serve` and `codegraph server start` now watch the project root. A file event outside the directories that default discovery ignores (`node_modules`, `.git`, `.codegraph`, `dist`, `build`, and similar) and outside a cache directory that `--cache-dir` or `CODEGRAPH_CACHE_DIR` moved into the project clears the session's cached freshness result at once, so a query no longer reuses a `fresh` answer that is up to 5 seconds old. 500 ms after the last event, and at least 5 seconds after the previous background refresh ended, the server rebuilds the index in the background, including after a change burst above the automatic refresh limits (such as a branch switch) that used to stay `stale` until `refresh_index`. The watcher pauses after 30 minutes without a tool call and resumes on the next one, and the freshness check of each tool call stays the authority. Pass `--no-watch` to turn it off, or use the library options `watch`, `watchDebounceMs`, `watchMinRefreshIntervalMs`, and `watchIdleMs` on `serveCodegraphMcp`.
- MCP cold-start budget. `search`, `explore`, `orient`, `get_file` with `includeGraphContext`, `review`, `packet_get`, `workspace_symbols`, and `impact` that would wait longer than `--index-wait-ms` (library option `mcpIndexWaitMs`; default 15000, `0` waits without limit; `codegraph server start` forwards it) for an index build that is running now return the normal result `{ "status": "index_building", tool, message, retryAfterMs, waitedMs, progress }` instead of blocking until the client's request times out. The build continues, concurrent calls share it, and the same call succeeds once it ends; a cancelled call stops waiting at once. Every other tool waits for the index without a limit, as before. A `review` of a range without a changed file is answered from git and never waits. See "Cold start and `index_building`" in `docs/mcp.md`.

### Changed

- GitHub release descriptions now include the changelog section for the released version.
- For non-SCSS definitions, any candidate or scanned file with an outermost Tree-sitter `ERROR` or `MISSING` range makes find-references coverage `partial` with `parse_error` and marks that file affected, regardless of the range contents. SCSS remains exempt because its grammar reports `ERROR` on supported module syntax. Files without a usable native syntax-tree projection are also marked `parser_degraded`, including on warm-cache rebuilds.
- The native addon now runs on the Tree-sitter 0.27.1 runtime (was 0.25.10); no grammar crate changed. Building it from source needs Rust 1.90 or newer; published installs are unaffected. Parse trees are unchanged for files a grammar parses cleanly; inside an `ERROR` region the runtime recovers in a different shape, so a file with syntax its grammar does not support can get different `ERROR` ranges, chunk boundaries, and recovered symbols, most visibly in CSS, Less, and SCSS. Cached index data is rebuilt once.
- `codegraph grep --query` now rejects a Tree-sitter query predicate that does not end in `?` or `!` (`#eq` in place of `#eq?`) instead of ignoring it, so such a query returns no matches, as other invalid queries do. Built-in queries are unaffected.
- `codegraph mcp serve` and `codegraph server start` now answer `initialize` and `tools/list` before the index is built: the warmup runs in the background, and the HTTP server listens before it ends. Before, the stdio server read no request and the HTTP server accepted none until the base index was built, so on a large project the first request timed out. The default warmup also builds the search index (`search-v1.sqlite`) after the base index, so the first hybrid or text `search` and `explore` no longer build it; `--warmup-symbols` builds the detailed symbol graph in the background, and `--no-warmup` builds on the first tool call that needs the index. `get_file` without `includeGraphContext` never waits for the index, and `--startup-timeout-ms` now covers only the start of the process.

### Fixed

- Kotlin indexing no longer hangs on a file that ends in the middle of an annotation (`@Ann`, `@get`, `@set:Foo`, or a lone `@` at the end of the text). One-line class bodies (`class A { val x = 1 }`), annotated top-level declarations, `[]` collection literals, multi-dollar strings (`$$"..."`, with a `$${name}` or `$$name` template read as a reference and a shorter run of dollars read as text; a short template name may start with any letter the grammar reads as an identifier or be backtick-quoted, in single- and multi-dollar strings, on every platform), `dynamic`, `final` and `by` used as identifiers, and a nested class followed by `private constructor(` now parse without errors. A long run of dollars before a template in a multi-dollar string, or of quotes before the end of a triple-quoted one, no longer stalls the parse (200,000 dollars took about a minute). The native addon builds Kotlin from a pinned fork of `tree-sitter-kotlin-ng` that carries these upstream fixes; cached index data is rebuilt once.
- Kotlin: identifiers, labels (`name@`), and template names written with CJK ideographs, Hangul syllables, or any other Unicode letter are read as names. The pinned grammar was generated by a tree-sitter-cli whose Unicode tables kept only the end points of the CJK and Hangul ranges and stopped at U+10915, so `val <name> = 1` ended in an `ERROR`, the file declared only the names before it, and its references stayed `partial`. The grammar is regenerated with a CLI that reads the whole letter class (Unicode 16.0). A label now reads the same letters as an identifier (before, a label with a letter above ASCII, such as a Katakana loop label, was read as a call followed by an annotation), and a name that starts with a keyword and continues with a letter or a decimal digit above ASCII (`in` and a CJK letter, `in` and an Arabic-Indic digit) is a name on every platform: at the start of a line it is a call, not the keyword that continues the statement above (on Linux it was read as the keyword `in`), and in a `when` condition or a class member it is no longer a parse error. Cached Kotlin index data is rebuilt once.
- Native-extraction, query-index, and raw SQLite query worker pools no longer abort the process on Node 22.16 when a pool is destroyed while one of its worker threads is still starting (`FATAL ERROR: v8::Module::IsGraphAsync must be used on an instantiated module`). Piscina loaded each worker module with `require()` first, which on Node 22 runs through `require(esm)`, and terminating a worker in the middle of that load aborts the process. Workers now start with `--no-experimental-require-module`, so Piscina falls back to `import()` at once.
- C#: plain, static, global, and alias `using` directives and block/file-scoped namespaces are now indexed from native Tree-sitter nodes. Commented namespace aliases and `X::Type<T>` references now resolve for navigation and references. Mapped extensions preserve C# namespace scope during compilation-unit lookup; native parse or projection failures retain their cause and report parser degradation instead of appearing as empty namespace facts. Split-namespace aliases are included in cross-directory reference candidates, so references agree with go-to-definition. Conditional namespace and type declarations under `#if`, `#elif`, and `#else` retain their enclosing namespace.
- C#: Unsupported aliases keep their local binding, so imported decoys stay shadowed. A dotted use of a compilation-unit namespace alias (`X.Type`), including an alias under `#if`, `#elif`, or `#else`, is unresolved for navigation, references, and graph edges inside a namespace whose enclosing chain declares `X` in an indexed file of the importer's project (its nearest `.csproj` directory) as a namespace or a type without type parameters (a generic `X<T>` does not bind the bare name `X`); a `file` type counts only in its own file, and a sibling project's declaration does not count. The check reads the current index instead of a cached importer, so a warm cache agrees with a cold build after another file adds, changes, or deletes that declaration. Type arguments of an unresolved generic alias target remain ordinary references, and namespace discovery and namespace-fact caches honor language-extension mappings.
- C#: A name qualified through a generic type (`N.Outer<int>.Inner`), in a `using` alias target, a field type, or a `new` expression, is no longer read as the type `Inner` in a same-named namespace `N.Outer`. Navigation, references, and graph edges leave it unresolved, so a namespace decoy gains no false reference or `instantiates` edge; type arguments inside the name remain ordinary references.
- C#: A use led by a namespace alias (`X::Type` or `X.Type` after `using X = N;`) stays unresolved for navigation, references, and graph edges while a C# file of the importer's project has no readable syntax tree, because that file may declare the same type; the alias keeps its dependency edges. The check reads the current index instead of a cached importer, so a warm cache agrees with a cold build once the file recovers. `using T = N.Type;` binds the one file that declares `T` without type parameters, including `partial` parts in files with a mapped C# extension. Each C# file's namespace regions and declared types are read from its syntax tree once, when the file is indexed, and stored with its module, so go-to-definition and references parse no C# file for them. A cold build parses each C# file once more on the main thread for the first namespace scan. A C# file whose tree cannot be parsed is attempted once during dependency-edge collection and reported as one parser degradation.
- C#: An explicit alias whose target is unresolved (`using B = Missing.Box;`, or a generic `using B = N.Box<int>;`) now keeps `B.Nested.Run()` unresolved for navigation, references, and graph edges, instead of reaching a same-named type that `using Other;` imports or a namespace named `B` that the project declares. An alias binds only where it is in scope (its namespace block, or the file for an alias before every namespace), so an alias in a sibling or reopened namespace block no longer hides that type, and of several aliases of one name in scope the one in the nearest namespace block binds, whether it names a type or a namespace. The detailed graph follows the same alias for member calls and records no type-use edge from an alias that two aliases share or that sits in another block, where it used to record edges to the last alias of the file.
- C#: A dotted use of a namespace alias declared inside a block namespace or after a file-scoped header (`X.Type`) is now unresolved when a namespace nested below the alias's own namespace declares a namespace or non-generic type `X`, because C# finds that nearer declaration first. The check reads the current index, so a warm cache agrees with a cold build.
- C#: A `using` directive inside a namespace (`using N;`, `using T = N.Type;`, or `using X = N;`) now resolves nothing when a namespace enclosing the directive declares a namespace or non-generic type named like the first segment of its target (`A.N` for `namespace A { using N; }`), or may declare it in a project file with no syntax tree, instead of binding the global `N`. A name that another `using` supplies stays unresolved when such a shadowed `using N;` may bring it in too (`A.N` declares it, or an unread file could), instead of resolving to the other `using`, and a dotted name led by it (`B.Nested.Run()`, `B.Nested value;`) no longer falls back to a project namespace `B`. The decision reads the current index when the lookup runs, so warm and cold builds agree. The directive's dependency edge and import node still follow its text, and `using static` is not checked.
- C#: `using B = N.Solo;` no longer binds the generic-only type `Solo<T>` through the path `N/Solo.cs` once a project file declares namespace `N`. The alias stays external with no dependency edge, as it already did when `Solo.cs` sat at the project root.
- Java and Kotlin: package clauses, imports, and top-level declarations are now read from native Tree-sitter nodes instead of source text. A dotted package or import name with whitespace or a comment between its segments now resolves for navigation, references, and graph edges. A Kotlin `fun interface` and a backtick-quoted top-level name are now package declarations, so an import that spells the name the same way resolves to its file; before, `fun interface Handler` was read as a declaration named `interface`.
- Kotlin: an extension or generic top-level function is declared under its own name, so `import p.shout` and `import p.gen` resolve to their file. A receiver type is no longer read as a declared name: `import p.String` no longer resolves to the file that declares `fun String.shout()`.
- Java and Kotlin: a package file that was not read in full, because it is over the native size limit or a syntax error reaches the top of its tree, keeps its package and the names read before the error. A named import from that package stays unresolved while the file may declare the name; a file that cannot be parsed at all, not even its head, or whose package clause was not read (a syntax error before it, or comments past the head of a file that is too large to parse), may declare the name in any package. A Kotlin import is not proven by a class alone, because a function or typealias can share its name; a Java import of a proven type still binds. A Java file can declare a package-private type under any name, so an importer of the same package keeps it as a possible declarer, while another package can import only the public type its file name spells. A package wildcard (`import p.*`) names every file of its package, so it also marks its importer while a file of the package was not read in full or a file whose package could not be read may belong to it; it still lists the files it can place. The importer is counted as parser-degraded, is extracted again by the next full build once the file reads, and no longer falls back to a file named after the type.
- Java: the dependency edge of `import static p.Util.run;` now names the file of the type that owns the member (`p.Util`), as its binding already did, so the two agree, including while a file that was not read in full may declare the owner. Before, the edge followed the path `p/Util/run` and its shorter prefixes, which names a file only when the project's directories repeat the package, so a Maven layout had no edge to the owner. The edge is still named as the import is written. A static or type wildcard whose owner such a file may declare now marks its importer for a retry, as a named import does.
- Generic alias targets are not resolved through their type arguments: C# `using X = N.Box<int>`, C++ `using X = Y<int>`, Kotlin/Swift `typealias X = Y<Int>`, and TypeScript `type X = Y<string>` do not enable member navigation through the generic target. Member navigation returned `not_found` in probes for all five languages; navigating on the alias name returned `not_found` in C# and found the alias declaration in C++, Kotlin, Swift, and TypeScript.
- TypeScript and JavaScript rename preview leaves namespace-export names and namespace-member imports unchanged when renaming a member, avoiding spurious import edits and shadowing conflicts. A namespace-member rename is marked unsafe when any reachable export path preserves an explicit alias, including aliases forwarded through export \*; unaliased namespace-member uses remain renameable.
- TypeScript and JavaScript rename preview now also marks a namespace-member rename unsafe when the explicit export alias (`export { x as x }`) is reachable through `export *`, `export * as ns`, or a named re-export of a namespace. Before, such a rename was reported safe and changed `group.value()` while the public export kept its name.
- TypeScript and JavaScript: find references now includes member uses through a namespace re-export (`export * as nested from "./source"`), whether the consumer imports `nested` by name or the barrel with `import * as ns` (`ns.nested.value`). Before, goto found the definition but references missed these sites while reporting complete coverage.
- Python: Inside a class, `self.<name>` resolves to a value-bearing assignment to `self.<name>` in that class, preferring `__init__`; annotation-only declarations do not shadow same-named class attributes. References from instance writes and definition- or handle-based requests resolve to the preferred assignment and separate instance uses from same-named class attributes; mapped Python extensions use the same rule. A `@property` getter or setter, or a `property(get)` or `property(get, set)` descriptor, keeps `self.<name>` writes on the descriptor instead of treating them as instance attributes. Without a descriptor or instance assignment, `self.<name>` continues to resolve to the class attribute; the detailed graph reuses parsed owner and member facts across repeated receiver calls.
- Python: Find-references on a property getter, setter, deleter, or a setter-bearing `property(...)` assignment reports partial coverage with `strategy_unavailable`, so rename preview is unsafe. Getter-local variables retain complete references and safe rename previews. Rename preview started from a later `self.<name>` write uses the preferred `__init__` assignment.
- Python: `self.<name>` and instance receivers now resolve to a property declared in a base class (`@property` or `property(...)`) before an instance attribute that a subclass writes with `self.<name> = value`. The last class-level binding decides: `property(...)`, `@property`, and a replacing `@<name>.getter` each make a new property and are its target, `@<name>.setter` and `@<name>.deleter` keep the earlier one as the target, and a later plain binding such as `<name> = 0` replaces it. An annotation without a value (`<name>: int`) binds nothing and hides no base property, while a plain class attribute found first still does. With several bases, the property is the one of the class that every other class binding the name derives from, at whatever level it sits, so a base listed again beside a subclass of it does not take it. `self.<name>` stays unresolved when the nearest bindings disagree (a plain attribute in one base, a property in an unrelated one) or when unrelated bases each bind a property, because the method resolution order is not rebuilt. Find-references on a `@<name>.getter` definition reports partial coverage, like the other property accessors.
- SQL: statement blocks open only on bare `BEGIN` and bare `CASE`. `END IF`, `END LOOP`, `END WHILE`, `END REPEAT`, and `END FOR`, with an optional label and then `;`, close nothing, so a loop stays inside the routine. `END CASE` closes the innermost `CASE`. Any other `END`, including T-SQL `END IF @x` with no semicolon after `IF`, closes the innermost frame. A `GO` on its own line ends the batch even when a frame is still open. A `CASE` inside a `WHILE` condition, columns named `while` and `loop`, `WHILE repeat < 10 LOOP`, and MySQL `DO CASE ... END` no longer swallow the next statement or its table read. Qualified names, labeled loops, `CASE .5`, and a `--` inside a string are unchanged.
- SQL: a call to a routine is now a reference to it. Find-references and go-to-definition follow `name(` and `schema.name(` in queries and expressions, `CALL name`, T-SQL `EXEC name`, `EXECUTE FUNCTION name()` in `CREATE TRIGGER`, and calls inside `$$` and `BEGIN`/`END` bodies; `DROP`, `ALTER`, `COMMENT ON`, and `GRANT ... ON` statements that name a routine count too. Before, only the definition was found, and coverage said `complete`. Impact now reaches the files that call a changed routine, and rename preview lists the call sites.
- SQL: a routine name that two definitions carry, such as overloads or a repeated `CREATE OR REPLACE`, now gives `not_found` from a call and `partial` reference coverage. A column or table that shares a routine's name no longer resolves to the routine, and a trigger and the function it runs can share a name.
- SQL: impact analysis now finds the references of a changed SQL object, as it does for other languages. A read or call inside the changed file is found, and the changed file is listed with a `directRef` reason. A reference lookup for a SQL definition that is not in the index now gives `not_found` instead of an empty `complete` result.
- SQL: rename preview now edits the name in a schema-qualified reference such as `public.users` or `public.f()` and keeps the qualifier. Before, such a reference was left out as an unsafe site, and several references to one name in a file collapsed into one edit.
- SQL: go-to-definition and `refs` on a routine named by `DROP FUNCTION`, `ALTER FUNCTION`, `CALL`, or `EXEC` no longer resolve to a table of the same name when the project defines no routine; they give `not_found`, as they already did when another routine was indexed. A `DROP FUNCTION f, g` or `GRANT ... ON FUNCTION f, g` target list now names every routine in it, and a MySQL `INSERT IGNORE` or T-SQL `INSERT TOP (n)` table or a column named `call` is no longer read as a call.
- SQL: a column qualified with the name or alias of a routine called in a `FROM` list, as in `SELECT get_users.id FROM get_users()`, no longer resolves to a table of the same name; go-to-definition gives `not_found` and `refs` leaves it out. A comment between `SELECT`, a comma, or `(` and a column named `call` no longer makes the column a call. Statement splitting now follows PostgreSQL and SQL Server nested block comments, so a statement or call inside `/* a /* b */ c */` is no longer read as code; text whose comments do not balance as nested is still read as MySQL and SQLite read it.
- SQL: routine-source aliases now follow their query scope, keeping outer table references visible beside an inner routine source and returning `not_found` with `partial` reference coverage for an alias shared by both sources in one query. PostgreSQL `E'...'` strings with backslash-escaped quotes no longer split at an internal semicolon or invent a routine call or relation read; a following real call is still found. Nested relation sources, including non-CTE `JOIN` and `EXISTS`, now produce read/graph facts while expression-level `FROM` does not invent a relation; exact `FROM schema.table` sources also identify an implicit table qualifier even if another schema defines the same basename.
- SQL: a source clause inside a `BEGIN`/`END` body now ends at the statement's semicolon and at the next query, so `SELECT u.id FROM users u; SELECT g.id FROM get_users() g` keeps the `users` binding. The statements inside that body are split and read on their own, so `FROM users` is a table reference and coverage stays `complete`. `IS [NOT] DISTINCT FROM` is recognized across comments and whitespace of any length. A comma-separated source after a join predicate, as in `FROM a JOIN b ON a.id = b.id, generate_series(1, 3) norm(i)`, keeps `norm(i)` an alias column list; a call in the `ON` predicate or in a source's arguments is still a call.
- SQL: a `JOIN` takes the first source of its own query, so in `SELECT * FROM users JOIN orgs ON orgs.id = users.org_id WHERE EXISTS (SELECT 1 FROM accounts a JOIN roles r ON r.id = a.role_id)` `roles` joins `accounts`, not `users`. A `CASE` expression's `END`, and `END IF` or `END LOOP`, no longer ends a `BEGIN`/`END` routine body, so `SELECT CASE WHEN id = 1 THEN 1 ELSE 0 END AS flag FROM users` inside a procedure still reads `users`. Finding references scans a statement's object names once instead of once per qualified name.
- SQL: a T-SQL `END` before another `IF` is not `END IF`, so consecutive `IF ... BEGIN ... END` blocks still let a following `GO` separate procedures and each procedure is indexed. `END IF`, `END LOOP`, `END WHILE`, and `END REPEAT` close a block only after the matching opener (`IF ... THEN`, `LOOP`, `WHILE ... DO`, or `REPEAT`). A variable or qualified name such as `@case`, `:case`, `$case`, `t.case`, `"case"`, or `[case]` is not a `CASE` block. A `JOIN` inside a `WITH` body is recorded once. An aggregate `FILTER (WHERE ...)` clause is not a call of a routine named `filter`; `filter(x)` still is.
- SQL: an `UPDATE ... FROM` or `DELETE ... USING` keeps its own alias, so in `SELECT u.id FROM users u; UPDATE accounts SET id = u.id FROM accounts u` the first `u` is `users` and the second is `accounts`. A subquery of that statement still sees the alias. A PostgreSQL routine body written as `AS 'SELECT normalize_email(e)'` is scanned like a `$` body when the language is SQL, PL/pgSQL, or omitted; a doubled quote stays in place, so the call's offset does not move. An ordinary string, a parameter default, and a body in another language stay masked. References of that call are `complete`, and rename edits it.
- SQL: keyword-shaped variables and qualified names no longer break query aliases; T-SQL computed columns link routine calls, while CAST types and `ON CONFLICT`, `OVER`, `FILTER`, and `WITHIN GROUP` clauses no longer invent routine references or rename edits.
- SQL: a file is read as SQL by the language registry, not by the literal `.sql` suffix, in every SQL feature. Go-to-definition, find-references, rename preview, `refactor-plan`, `review` SQL context, `explain` related SQL objects, artifact `graph.json` `sql:` ids, `graph --sql-artifacts`, and duplicate SQL handles now cover `.ddl`, `.pgsql`, `.mysql`, and any suffix that `languages.extensions` maps to `sql`. Before, an object in such a file was indexed but `goto` gave `not_found`, `refs` returned only its declaration, rename preview made no edits, and the other outputs left the file out.
- CLI: `goto`, `refs`, `dumpmod`, `graph`, and `review` now apply `languages.extensions` from `codegraph.config.json`, as `index`, `inspect`, and the other commands already did. Before, a file with a mapped suffix was not indexed for them: `dumpmod` answered `Module not indexed`, `goto` and `refs` answered `not_found`, `graph` built no edges, symbols, or SQLite rows for it, and `review` reported no SQL context for it.
- Duplicates: a file whose suffix `languages.extensions` maps to a language, such as `.psql` mapped to `sql`, is now compared by `codegraph duplicates`, `inspect --duplicates`, `review`, and `findDuplicates()` as that language, with its chunks and syntax tree. Before, detection skipped every suffix that is not built in, so such a file never produced units. Cached duplicate units are keyed by the mapping, so a changed mapping recomputes them, and units that an earlier version cached are recomputed once.
- Duplicates: cached duplicate units are now keyed by the core algorithm epoch, the language behavior epoch, and the native runtime, so an upgrade that changes parsing or indexing recomputes them. Before, their chunk boundaries, symbol units, and AST-shape hashes survived such an upgrade for up to 30 days. Units that an earlier version cached are recomputed once.
- SCSS: a directory resolves to its `_index.scss` partial, so `@use "lib"` reaches `lib/_index.scss` as it already reached `lib/index.scss`.
- SCSS: avoid incorrect local shadowing targets and interpolated placeholder references; resolve project modules named `meta` and forward members named `show`/`hide`, while inherited `sass:meta` lookups keep conservative reference coverage.
- SCSS: rename preview now reports scoped mixin and function captures (including inverse local renames and forwarded names); interpolation in loud comments no longer hides following declarations or changes argument context.
- SCSS: find references on a mixin or function declared inside a block includes the bare calls and includes in that scope (`-` and `_` are the same character) and does not include a later use outside the block. Rename edits those local calls and is safe when the new name captures nothing.
- SCSS: a dynamic lookup in the block where a scoped function or mixin is visible (`function-exists`, `get-function`, or `call` for a function; `mixin-exists` or `get-mixin` for a mixin; proved `sass:meta` or a legacy built-in; `-` and `_` equivalent) now makes reference coverage `partial` and rename unsafe. Proved calls and includes are still edited, and the lookup string is left unchanged. A lookup outside that block does not.
- SCSS: a namespaced `@include ns.mixin;` or `ns.fn()` call no longer defines a same-file symbol named after the mixin or function, and a declaration after one is indexed. Find-references from the use site now lists the definition and the other uses; before, it returned only the use site with `complete` coverage, and a `$variable` declared after the include was missing from the index. A `sass:meta` member such as `meta.load-css(...)` gives `not_found` instead of resolving to a same-named local. The Tree-sitter 0.27 runtime recovers these forms, which the SCSS grammar does not parse, without the spurious class-selector nodes.
- Disk cache writes of the project snapshot, the bloom filter sidecar, and the detailed symbol graph sidecar now retry a rename that fails with `EBUSY`, `EPERM`, or `ENOTEMPTY` and sync the cache directory afterwards, as index manifest writes already did. Before, one transient file lock during the rename (an antivirus scanner or indexer on Windows) silently dropped the write, so the next run rebuilt that cache instead of reusing it.
- Type hierarchy (supertypes, subtypes, implementations, and the MCP tools and refactor plan built on them) and review candidate tests now sort by code unit, like call hierarchy, so order, `--limit` survivors, and diamond results no longer depend on the host locale or differ for mixed-case, underscore, or non-ASCII names.
- A path under a regular file (ENOTDIR) is treated as a missing path by the confined-file nearest-existing-ancestor check and by the `files` and `additionalFiles` normalization, matching Windows on Linux and macOS instead of throwing a raw `ENOTDIR` error.
- `docs/cli.md` no longer says `index --full` forces a full rebuild; it prints per-module counts as text and reuses the cache, and `--json` prints the details.
- `analysis` and each search result's `provenance.backend` (search, explain, rename preview, `index --json`, and `graph --json`) now describe every indexed file instead of only the files the current build parsed. Before, a build served from the module cache, or one that re-parsed only a docs file, reported `backend: "unknown"`, and an incremental rebuild dropped files that native skipped (oversized or failed) from the skipped-file count that gates rename safety. Each module now records whether native parsed or skipped it, and whether part of it could not be indexed (its syntax tree could not be built, or the imports of its source or of an embedded Vue or Svelte block could not be extracted), so a cold build, a warm session, and a rebuild after any edit report the same backend and skipped files, counting each skipped or degraded file once, including a file whose syntax tree could not be rebuilt and a component whose style block failed to extract. `unknown` remains for a project that indexes no native-supported file.
- A file that grew past the native size limit, or began to fail processing, after the disk cache held its parsed module is now stored in the project snapshot as skipped or parser-degraded, without its old symbols. Before, a later rebuild restored the file's old cached module, so it lost its skipped-file count and its old symbols came back. A file whose processing fails now counts in the skipped-file count of `analysis`.
- C#: a `using X = N.Type;` or `using static N.Type;` whose type lookup cannot read a C# file of the project, such as a file that discovery ignores, now marks its importer parser-degraded, so `analysis` keeps counting it after a docs-only rebuild and in a new session, and the next build that changes a file extracts the importer again. Before, only the build that read the file counted the failure: a later rebuild reused the importer with its alias still unresolved and reported `analysis` complete, and the alias stayed unresolved after the file read again.
- MCP `get_file` with `file: null`, or a missing or non-string `file`, now fails with `Invalid parameters for get_file: file: expected a project-relative file path string, received null`.
- An MCP server that kept running through an in-place package upgrade now answers a tool call that needs a module the upgrade removed with an error that says the codegraph package changed on disk and the MCP server must be restarted, in place of Node's `Cannot find module` text.

### Security

- Update `zod` to 4.6.6 or later to fix GHSA-mrhx-c7xc-m3w5, where validating oversized constrained collections could exhaust memory. Codegraph validates MCP tool arguments with zod.
- Update `@hono/node-server` (used by the MCP HTTP transport) to 2.1.3 or later to fix GHSA-rmxm-3fg6-px4f, where `serveStatic` decoded request paths twice and could bypass middleware on static paths. Codegraph does not call `serveStatic`.
- Update the MCP SDK to `@modelcontextprotocol/server` 2.3.1 and `@modelcontextprotocol/node` 2.1.1 to fix GHSA-jm63-cq47-j5jp (shared HTTP transports could deliver one client's messages to another), GHSA-46jr-4wx8-v453 (one request could exhaust server memory during validation), and GHSA-rvq5-wwqv-78pq (bearer tokens for another service were accepted). With this SDK, a stdio server closes when stdin ends, so a request still unanswered at that moment gets no reply; clients that keep stdin open are unaffected.

## [3.0.1] - 2026-10-17

### Added

- Terraform (`.tf`) support. Each module directory is indexed as one namespace: `variable`, `output`, `locals`, `module`, `resource`, and `data` declarations become symbols, and the new `resource`, `data`, `module`, and `output` symbol kinds are accepted by `codegraph symbols --kind` and MCP `workspace_symbols`. A module with a local `source` depends on every `.tf` file in that directory; registry and Git sources stay external. Go-to-definition, references, rename preview, and impact mapping follow `var.`, `local.`, `module.`, data source, and resource references, module outputs, and module call arguments. `.terraform/` directories are no longer discovered.

### Security

- Update `smol-toml` to 1.9.1 to fix GHSA-r4xh-jqrq-34v2, quadratic-time parsing of crafted TOML. Codegraph parses TOML for Cargo manifests and Codex installer configuration.

## [3.0.0] - 2026-10-05

### Breaking

- Remove the `native` build option and `--native` CLI flag. The native addon is required; a missing addon is an error. Use `codegraph doctor` to diagnose installation problems.
- Remove reduced mode and regex fallback when native parsing or queries fail. Files over the native size limit are skipped with a `sourceTooLarge` report; native query failures are reported as `queryFailure`.
- Make `@lzehrung/codegraph-native` a required dependency. Remove the `fallbackImportExtraction` report field and the `reduced` and `mixed` analysis modes. Graph-only document and stylesheet extraction remains supported.
- Remove `--fast-graph`, `graph.fast`, and `--incremental-strict`. Every file uses the native import query.

### Fixed

- Python imports in a `TYPE_CHECKING` guard are type-only bindings and file dependencies, not runtime imports. Native extraction records every module in `import a, b` and records an import in a one-line compound suite, such as `if enabled: import feature` or `if enabled: from models import User`, as a non-module-level binding.
- TypeScript, Java, C#, and Kotlin resolve calls through chains of declared-typed fields (such as `this.repo.find()`), while unannotated fields remain unresolved and unrelated same-named methods are excluded. A qualified field type such as `B.Repo` in C# is never resolved to a same-named type of the current namespace.
- Members inherited through a type that declares none of its own now resolve in go-to-definition, references, and call graphs: `Derived d; d.run();` finds `Base.run` in C++, C#, Java, Kotlin, PHP, Swift, TypeScript, JavaScript, and Ruby. Rust finds a trait's default method through a type that implements the trait, and Go finds a promoted method through an embedded struct, including when the method, the type, and the call are in different files of the package.
- Go: a method declared in another file of the package resolves on a local of that type, and `d.Base.Run()` through an embedded field resolves.
- Fully qualified calls resolve without an import: `com.example.Util.add(1, 2)` in Java, `calc.add(1, 2)` in Kotlin, `calc::add(1, 2)` in Rust, and `\App\add()` in PHP, which before had no call-graph edge. In mixed Java and Kotlin code, a package-qualified name also reaches a type in the other language. Java sees Kotlin types but not Kotlin top-level functions, and a Java type without `public` stays in its package.
- C++: a namespace alias such as `namespace dm = a::b;` is followed, and `Base::run()` called from an override now has a call-graph edge.
- Kotlin and Java: an imported function or static method with several overloads goes to the overload that accepts the call's argument count. Before, none of the calls resolved. A count that two overloads accept stays unresolved.
- Swift: a call through a `typealias` of a type, such as `Fast.add()`, resolves.
- JavaScript and TypeScript: `new Derived().run()` goes to the inherited instance method when `Derived` declares only a `static run()`. In C++, Java, C#, PHP, and Python, a static member with that name still hides the inherited one, as in those languages.
- TypeScript, JavaScript, Python, and Rust: a parameter or local that shadows a module import alias (`import * as api`, then `function f(api) { api.run(); }`) is no longer a reference to, or a call of, the imported module's `run`. A local that holds the same module, such as `let api: typeof import("./api")` assigned `await import("./api")`, does not shadow it.
- TypeScript: a function declared inside a method body, such as a local `function helper() {}`, no longer joins the class member `helper` as one overload set. `this.helper()` keeps its edge to the class member in the call graph instead of moving to the local function.
- C++: a qualified call such as `dm::add()` resolves through the closest visible `dm`, including a namespace alias or nested namespace in the enclosing namespace, instead of an unrelated global `dm`.
- Kotlin: with `import calc.*`, a call goes to the overload that accepts its argument count even when the overloads are in different files of the package. Java and Kotlin package wildcards include types from both languages' files in the package; Kotlin also imports top-level Kotlin functions, while Java does not. Java `import p.*` does not import class methods, enum constants, or nested types, and Kotlin package wildcards exclude class and companion members. Disk and memory caches also pick up files added to or deleted from an imported package, in either language. A Java type without `public` is not imported from another package. When `p.C` is a class, `import p.C.*` imports its nested types, including enums, not its methods. A Java enum can also be the owner `C`. A named import such as Java `import p.KotlinType;` resolves a type declared in the other JVM language; Java still does not import Kotlin top-level functions. Java `import static p.Util.*` imports only the static members and nested types of `Util`, not its instance methods or other types in the same file. From another package, it also skips package-private and protected static members. A named `import static p.Util.hit;` binds only the static `hit` members of `Util`. A package-private Java method is not inherited by a subclass in another package, so `hit()` there does not resolve to it.
- C# and Java: when a derived method overrides a base method with the same parameters, a call that only the base method's defaults accept no longer goes to the hidden base method.
- Ruby: `require_relative "foo"` resolves next to the requiring file. Before, it was looked up from the project root, so in a subdirectory it stayed unresolved or picked a same-named file at the root. `require "foo"` keeps its rule.
- Java and Kotlin: `import p.C` binds class `C` even when a package `p.C` also exists, and `import p.C.*` names the package. Import bindings, file-graph edges, and go-to-definition now agree on the target.
- Java and C#: a call that only an inherited overload accepts, such as `this.hit(1)` with `Base.hit()` and `GrandBase.hit(int)`, now has a call-graph edge to `GrandBase.hit`, as go-to-definition already found. An override with the same parameters still hides the ancestor method.
- Ruby: `Calc.add` and `Counter.zero` calls through a module or class name have call-graph edges. `require_relative` no longer makes instance methods importable names, so references of a method no longer list same-named methods of unrelated classes.
- Zig: `const area = @import("shapes.zig").area;` goes to `area` in `shapes.zig`. Calls and construction through a type in another file (`box.Box{}`, `counter.Counter.zero()`) have call-graph edges, and struct literals record `instantiates` edges. A bare `@import("api.zig")` is now a file-graph dependency on `api.zig` instead of an external name.
- C# `using N.T` binds the file that declares type `T` when `N.T` is not a namespace. An ambiguous or unreadable match stays unresolved instead of a same-shaped path. A bare C# `using` or Ruby `require` prefers a same-named project file over an npm workspace package, and a C# import no longer binds a file of another language.
- A failed Python relative import such as `from .missing import x` is reported as `.missing`, including by `getUnresolvedImports`.
- An SCSS partial resolves for a source specifier. A `url()` document specifier still does not. A file with both `@use "icons"` and `url("icons")` keeps both dependencies; before, the second one was dropped.

### Changed

- Indexing is about 13% faster than 2.4.0, and detailed call graphs about 7% faster, on the codegraph `src/` tree with default threads. Comment and string masking no longer copies each file one character at a time, and a JavaScript or TypeScript file is masked once for export extraction instead of twice. Results are unchanged.
- Detailed call graphs build faster: callable facts (identity and accepted argument counts) are computed once when a file is indexed and stored in the cache, instead of being parsed again for each call.
- Existing caches are rebuilt on the first run after upgrading, so that run takes longer than usual.

### Security

- File discovery uses `tinyglobby` instead of `fast-glob`, so `braces` ([GHSA-vfj7-8cjw-p6xm](https://github.com/advisories/GHSA-vfj7-8cjw-p6xm), no patched release) is no longer a production dependency, and the temporary audit exception is removed ([#394](https://github.com/lzehrung/codegraph/issues/394)). Discovered files are unchanged. When a directory link reaches a workspace package by more than one path (for example a link cycle), the package keeps its own directory instead of an alias through the link; 2.4.0 could record a path dozens of levels deep.
- `piscina` now requires 4.9.4 or later, which fixes a prototype-pollution issue in its pool options ([GHSA-67c8-pqhq-4rmx](https://github.com/advisories/GHSA-67c8-pqhq-4rmx)).

## [2.4.0] - 2026-09-30

### Added

- `apisurface --undocumented` and `getUndocumentedApiSurface` return checked, undocumented exports with source locations and explicit partial coverage for unsupported or reduced-mode files. A documented TypeScript overload signature now documents its collapsed export.

### Fixed

- CommonJS fallback function exports now preserve leading JSDoc when a parser tree is available. Malformed cached docstring-coverage markers trigger a rebuild rather than reporting unchecked declarations as undocumented.
  CommonJS JSDoc now follows the assignment target instead of an unrelated same-named local.
- Warm `buildProjectIndex` and `buildProjectIndexFromFiles` builds with a disk or memory cache no longer keep import targets from before a file was moved, deleted, or added. Before, a module that did not change kept its old binding (for example, to a moved `a.ts`). Go-to-definition, references, and call graphs then returned `not_found` until a cold build. These builds now apply the same invalidation as `buildProjectIndexIncremental` (#389).
  - Adding, changing, or deleting a file that declares a C++ module, C# namespace, or Java, Kotlin, or PHP package re-resolves the importers of that name, as a cold build does. This includes files under unrelated names and files with a configured language extension.
  - A relative Python import such as `from . import mod` re-resolves when `mod.py` is added.
  - A build without a manifest deletes stale cache rows before it extracts them again. It keeps the deletion evidence when the build covers only an explicit file list.
  - A `memory` cache that evicted a payload, or a changed file whose old cache row cannot be decoded, re-resolves the affected importers until a complete build restores the rows.
  - The cache epoch changed, so rows from earlier versions are discarded on upgrade.
- C#: types imported by `using N;` now resolve in go-to-definition, references, and call graphs when namespace `N` is declared in more than one file, which is the usual layout. Before, nothing imported through such a directive resolved. Namespace-qualified calls such as `N.Type.M()` now resolve too. A `using` directive no longer binds a file in another language whose path matches the name, such as a root `p.ts` for `using P;`.
- C#: a bare name imported by `using static N.T;` now goes to the static member, constant, or nested type of `T` in go-to-definition, references, and call graphs. Before, it was not found. Instance, extension, private, and protected members are not imported, and a name that two sources provide stays unresolved.
- Java and C#: go-to-definition on a type-qualified call such as `Util.Two(1, 2)` goes to the static overload that accepts the argument count, including one declared in another part of a C# partial type. Before, it went to the first overload, and find references listed the call under that overload. Go-to-definition on an overload's own declaration now opens that overload instead of the last one. A method group such as `Util.Two` names no argument count and stays unresolved.
- `hotspots` help now describes fan-in and fan-out connectivity, not code complexity.
- Java and Kotlin: a bare call inside a class to an inherited method now goes to that method, in go-to-definition, references, and call graphs. Before, a same-package function, a wildcard import, or a Java static import with the same name won. A private base method is not inherited, so it does not take precedence, and in a Java static method such a call has no target. Go-to-definition, references, and call graphs now share one name-lookup implementation, so they cannot disagree on which declaration a name refers to.
- Go-to-definition and call graphs give the same answer for every call site in the language samples and in a new per-call-form test set. The graph now records calls it missed: Java and Kotlin static and `object`/companion calls through an imported or wildcard-imported type, qualified construction such as `new Utils.Inner()` in Java and C#, C# `using static` calls, Swift module-qualified calls (a regression in the previous release) and construction without `new` (`Foo()`), TypeScript same-file namespace member calls (#383), calls inside TypeScript generator functions and `await f<T>(x)`, calls inside Rust macro arguments such as `println!("{}", greet())`, and C and C++ calls through transitively included headers.
- Call graphs no longer contain edges that go-to-definition rejects: calls to private, `internal`, or `pub(self)` declarations that the caller cannot see (Rust, Java, Kotlin), unqualified calls to a Zig struct member, and C++ calls that name no visible or arity-compatible declaration.
- Go-to-definition resolves more TypeScript member calls: optional calls such as `store?.close()`, receivers declared `Store | undefined` (including after later assignments), loop variables reassigned from their own members, and a binding annotated `typeof import("./m")`, whose member calls resolve to that module's exports in go-to-definition and call graphs alike. A method parameter named like a class member (`replace(metadata: number)`) no longer hides `this.metadata()`, and a type literal's method signature and an object literal's method are no longer merged into one overload set.
- Call graphs record calls made inside named JavaScript function expressions and `exports.x = function () {}` assignments (such as transpiled `{ key: "render", value: function render() {} }` classes). A function assigned to an object member (`this.handlers.move = function () {}`) is no longer attributed to an unrelated same-named method.
- Go-to-definition no longer answers with the enclosing declaration when the position is inside a body or initializer: `trim` in `const handle = value?.trim()`, `import` in `import("./x")`, and `test` in `/re/.test(x)` are not found instead of resolving to `handle` or the enclosing function. A position on the declaration header and JavaScript/TypeScript `this` (outside an ordinary nested function) still resolve.
- Go-to-definition picks Swift overloads by argument count, as call graphs do. A call whose argument count the only candidate cannot accept still navigates to that candidate, so callers of a changed signature stay visible in references and impact; call graphs record no edge for it. An instance member called through the type name (Swift `Box.instanceHelper()`), a C# instance call from a static local function, a Python call of a module binding, a C struct function-pointer field call, and a Rust member or path call inside macro arguments are not found.
- Calls to functions with default, optional, rest, `params`, or `vararg` parameters now appear in call graphs, callers and callees, and impact results for TypeScript, TSX, C#, Java, Kotlin, and Swift. Overloads are chosen by argument count, and ambiguous calls stay unresolved instead of picking a wrong target.
- Impact argument-count hints are more accurate. They handle Python static and class methods, Ruby block parameters, Rust trait methods, and C# extension methods, and they no longer guess when a call spreads an array into arguments.
- Go, Java, Kotlin, C#, and Swift files that use each other without an import, because they share a package, namespace, or module directory, now resolve in go-to-definition, find references, and call graphs. Members split across C# partial classes or Swift extensions are found from every part. Private and file-local declarations still stay in their own file.
- Member calls through `this`, `self`, and similar receivers now navigate in C++, C#, Java, Kotlin, Ruby, and Swift. Calls through `super`, `base`, and `parent` go to the base class instead of an override in the current class.
- TypeScript and JavaScript: find references on an enum includes uses in other files. Imports of dotted file names without an extension, such as `./orders.model`, now resolve. Call hierarchy works on functions assigned to variables, such as `const helper = () => 1`.
- C and C++: `#include "x.h"` resolves relative to the including file, and `#include <x.h>` checks the configured include directories, so dependencies, go-to-definition, and references work for ordinary project layouts. Find references now reports call sites, and `struct` and `enum` tags stay separate from typedefs with the same name.
- C++: a function's header declaration and its definition are one symbol, overloads resolve by argument count, go-to-definition on an overload's own declaration opens that overload, and namespaces and `using` declarations resolve correctly. A `using namespace` in a header applies only after the `#include` that brings it in. Impact reports calls whose argument count no longer matches a changed C++ signature.
- C#: navigation respects namespace boundaries and resolves `using` aliases (including `Alias::Type`), `global::`, qualified generic types, and extension methods called through their static class. C# 11 `file` types stay inside their own file. `using PT = N.Point` resolves when namespace `N` is declared in several files; an ambiguous match stays unresolved.
- PHP: class, function, and method names match without regard to letter case, as PHP does, so references include differently cased uses and code in the global namespace. Class, function, and constant imports with the same name stay separate, and `use App\X` resolves to the indexed declaration of that qualified name. `class Child extends Base` never resolves to a function named `Base`.
- C++: out-of-line definitions qualified by a namespace (`int a::C::run()`) or returning a pointer (`int* Box::make()`), and in-class declarations returning a pointer or reference, are symbols, so they fold into their own class member for go-to-definition, references, and call graphs instead of borrowing a same-named member of another class. Inside an out-of-line member definition such as `int Box::run()`, a member of `Box` or its bases hides a same-named file-scope function for go-to-definition, references, and call graphs; a bare call the owner does not declare is an ordinary call again, so it keeps its call-graph edge. In a static member function, an instance member with that name still hides the global, so the call has no target. Rust: call graphs record calls only inside standard expression macros such as `println!`, `assert!`, and `vec!` (unqualified or through `std`, `core`, or `alloc`), not inside `macro_rules!` bodies or custom macro input such as `my_dsl::println!`. Kotlin and Java: a local variable in another method, or a member of an unrelated class, no longer hides a same-package function, so the call no longer binds a wildcard-imported function with the same name. TypeScript: `new N.C()` on a namespace class records an `instantiates` edge, and `N.C()` without `new` records no call edge.
- Swift: members of a constrained extension, such as `extension Box where T == Int`, are no longer offered on every `Box`.
- Zig: functions imported through `@import` resolve, and only `pub` declarations are visible to other files.
- TypeScript and JavaScript: overloaded functions resolve from other files; overload signatures collapse into one callable only when exactly one implementation exists, so `declare` and interface overloads keep one entry per signature. `module.exports = Widget` exports the `Widget` visible at that assignment. Default-exported classes, `module.exports`, `const util = require("./util")`, and `await import("./lazy")` bindings resolve member calls such as `util.helper()`.
- References include a use of a name declared later in the same scope when the language makes that declaration visible there (functions and classes, Python function-local names, JavaScript `let`/`const`). Variables are visible only after their assignment or declaration: in PHP, Ruby, Python, C#, and Kotlin an earlier use of a later variable is not a reference. Functions, classes, and methods keep their language's hoisting (a Python function body can call a module function defined later; a top-level call before the `def` cannot). In C and C++, a name is visible only after its declaration (a prototype counts), except class members, which are visible throughout their class. PHP references list each `$variable` use once.
- Java, Kotlin, C#, Swift, and C++: member calls on a parameter or local with a declared type (`void use(Greeter g) { g.hello(); }`, `Box b; b.run();`) resolve. Kotlin companion-object factories and extension functions resolve, and an instance method called through the type name no longer does.
- Python: `from pkg import name` binds a name that `pkg/__init__.py` defines before falling back to the `pkg/name.py` submodule, as Python does. `import pkg.mod` then `pkg.mod.foo()` resolves, a class named like its own file is found through a package re-export, and `super().method()` reaches a known base class.
- Ruby and PHP: `Widget.new` on a class from another file, cross-file inheritance and mixins, `new self()`, PHP 8 promoted constructor properties, and same-namespace PHP classes without a `use` line now resolve. A class nested in a Ruby module is no longer mistaken for a top-level class of the same name, and `class Inner::Tool` inside `module Outer` is `Outer::Inner::Tool` when `Outer` declares `Inner`.
- Rust, Go, and C: `super::Type`, workspace and path dependencies (including `workspace = true`), glob imports, and `impl` methods resolve and appear in call graphs. A path dependency resolves only into a directory whose `Cargo.toml` names that package, as Cargo requires, and a `Cargo.toml` symlinked from outside the project is ignored. A package's own binaries name its library by `[lib] name` when set; this applies only to binary targets of a package that has a library, and resolves inside that library's module tree. Go no longer resolves unexported names or methods from another package, including `v.hidden()` on a value of an imported type, and a call such as `v.Visible()` on `v := pkg.T{}` now appears in call graphs. A C function's header declaration and its definition share one reference list.
- When two wildcard imports provide the same name, codegraph follows each language's rule (Python: the last import wins; Java, Kotlin, and Rust: an explicit import wins) and otherwise reports the name as ambiguous instead of picking one. An explicit import that cannot be resolved still wins over a wildcard, so the name is reported as not found rather than taken from the wildcard. In Python, a later import rebinds an earlier local definition of the same name, and the reverse. The rule also applies to a receiver such as `X` in `X.method()`, a Python base class, a module bound by `from pkg import *`, and call graph edges. A Python name imported twice (`from a import X` then `from b import X`) follows the later import. In Java and Kotlin, an explicit import also wins over a class of the same name in the file's own package.
- Go-to-definition, find references, and call graphs now give the same answer for the same use.
- TypeScript: an interface or `declare` overload set without an implementation keeps one entry per signature, so a call goes to the signature that matches its argument count in go-to-definition, references, and call graphs. Overloads in different namespaces stay separate, and overloads split across merged interface declarations are chosen by argument count. When an overload set has an implementation, a call must still match one of the declared signatures: a call with an argument count that only the implementation accepts is not found and has no call edge.
- CommonJS: `module.exports = function () {}` resolves through `require()` and default imports like `module.exports = Widget`, and references include those uses. A module with only named exports no longer gets a default-import edge.
- Python: `from pkg import sub`, where `sub` is a package, binds to `sub/__init__.py`. Package members match file names with exact letter case, as Python does, so `pkg.Widget` does not resolve to `pkg/widget.py`. A plain `import pkg` does not make `pkg.child` resolve to `pkg/child.py`: Python binds that attribute only after `pkg.child` is imported, so go-to-definition reports not found and references mark such a use as partial. A parameter, local, or import named `super` shadows the built-in, so `super().m()` through it no longer goes to the base class.
- Rust: a path or workspace dependency whose `Cargo.toml` sets `[lib].path` resolves from that file instead of `src/lib.rs`.
- Java, Kotlin, and C#: when a same-package file cannot be read, a sibling-package name is no longer resolved as if that file could not declare it. A Kotlin `package p` clause without a semicolon counts as the same package.
- Code review: deleting a C or C++ file that includes one header both as `<x.h>` and `"x.h"` reports both removed edges. Deleting the header itself also reports both edges. `codegraph affected` also finds tests that include a deleted header through `--resolution-hint` include directories.
- CommonJS and default exports: `module.exports = Widget` stays the class value when properties are also assigned on it, so `require()` member calls resolve. This also works for TypeScript and TSX files and without the native parser. When a file assigns `module.exports` more than once, codegraph does not guess which value `require()` returns. A module that re-exports names (`export { x } from`, `export *`) is a namespace value, not its default class. A default-exported function does not resolve members through a same-named nested class. References include uses through nested namespace re-exports such as `require("./widget").helpers.helper()`.
- C and C++: `#include <x.h>` and `#include "x.h"` in one file stay two dependency edges in the file graph, disk-cache rebuilds, graph deltas, and drift reports. C++ overload selection no longer mistakes a use in another file for a declaration at the same position.
- Scope rules follow each language more closely. Python methods, nested classes, and comprehension bodies do not see names bound in the class body. In Kotlin, a use before a later local refers to the outer property. In C#, a local declared later in a block hides the field for the whole block, so an earlier use no longer resolves to the field. Ruby `foo()` with parentheses or arguments calls the method, not a local named `foo`. Go references include uses that go-to-definition already resolved. PHP `$widget` never matches a class, function, or import named `widget`.
- PHP: class, function, and constant positions resolve only to declarations of that kind. `new Base()` with only a `use function` import of `Base` has no instantiation edge, and references of `function Face` exclude `implements Face`.
- A warm disk-cache build picks up a newly added file that an existing import can now resolve to, including dotted file names such as `./data.model`, `.d.ts` declaration files, Python absolute imports, a Python module or namespace directory added to a package that `from pkg import name` already imports, a module added to a Python namespace package (no `__init__.py`), Java and Kotlin dotted imports, Rust modules, C# `using` namespaces, Go package directories, quoted C and C++ includes, and every tsconfig path alias target. Editing a `Cargo.toml` also refreshes Rust imports that depend on it. A newly added file that an import prefers over its current target (an earlier tsconfig path fallback, `foo.ts` over `foo/index.ts`, or a quoted-include sibling over a hint directory) replaces that target.

### Changed

- SQLite artifacts use schema version 4: `file_edges` has a nullable `include_form` column, so `#include <x.h>` and `#include "x.h"` stay two rows. Version 3 and older artifacts migrate on open; rows written before the upgrade keep `include_form` empty.

- `referenceCoverage` reports `partial` instead of `complete` when codegraph could not check every possible use, with the new reasons `strategy_unavailable` and `name_equivalence_unavailable`. A use that could name more than one definition, such as a C++ call that fits two overloads, counts as unchecked. Rename previews and impact treat these results as incomplete.
- Agent sessions with `freshness: { policy: "manual" }` report `{ state: "unchecked" }` from `checkFreshness()` instead of claiming `fresh` without checking. Code that handles every freshness state must handle `unchecked`.
- Existing caches are rebuilt on the first run after upgrading, so that run takes longer than usual.

## [2.3.31] - 2026-09-21

### Changed

- Per-language member access, dynamic import folding, import binding, and call-compatibility behavior now lives in typed registries keyed by language id. Registry consistency tests reject missing or stale rows, with no change to indexing results.

## [2.3.30] - 2026-09-21

### Added

- JavaScript class inheritance is extracted. `class Child extends Base` now emits `extends` edges from the JavaScript grammar's `class_heritage` node, so supertypes, subtypes, implementations, and `super.m()` call edges work in `.js` files instead of returning empty results.
- Go interface embedding and struct embedding emit `implements` edges, so an embedded interface reports its implementers.
- Per-language declaration visibility filters module exports. Rust publishes only `pub`, `pub(crate)`, and `pub(super)` items; Java hides `private`; C# hides `private` everywhere and `internal` at namespace or file scope; Kotlin hides `private` and `internal`; Swift hides `private` and `fileprivate`; C and C++ hide a file-scope `static` storage class, while a `static` member inside a class or struct stays exported. A hidden declaration stays a file local with working same-file navigation, and it no longer binds through an import from another file. Python keeps `__all__` and underscore filtering, and a module-level `from a import *` is now an `exportStar` re-export, so `from b import name` resolves like an ECMAScript `export *`.
- C# method and constructor parameters are indexed as locals, matching Java and Kotlin, so they appear in symbol lists, navigation, rename, and impact. Java constructor declarations and `...` spread parameter names are recognized declaration names.
- Astro scoped `<style>` blocks contribute document edges: `@import "./theme.css"` and `url(./bg.png)` resolve like they do in HTML, Vue, and Svelte. Handlebars gains the same embedded-HTML coverage, and Markdown, MDX, and AsciiDoc walk the shared HTML forms instead of an `<a href>`-only subset.
- Ruby `require File.join(__dir__, "name")` and PHP computed `include`/`require` chains rooted at `__DIR__` or `dirname(__FILE__)` resolve under the opt-in dynamic-import heuristics, with non-foldable paths still ignored.
- AngularJS framework edges cover every JS-family file the registry resolves, so TypeScript, `.mjs`, `.cjs`, and `.jsx` projects get the same `templateUrl`, controller-name, and dependency-injection edges that `.js` projects had.
- JavaScript `import type` and `export type` statements produce type-only import bindings and type-only graph edges, matching TypeScript.

### Fixed

- First-party import resolution now realpath-confines targets while keeping the logical path, scopes Java, Kotlin, C#, PHP, and Python symbol indexes to the nearest language manifest file (a directory named `build.csproj/` is not a C# project) so a same-named package in a sibling workspace does not bind, and no longer treats a directory as a file edge unless the language runtime does (Python regular packages, PEP 420 namespace packages, and Go package directories). A leading U+FEFF is stripped from `tsconfig.json` and other resolution source text so BOM-prefixed path mappings still apply.
- Zig container members no longer leak into file scope. A `struct`, `union`, or `enum` member function is reachable through `Self.helper()`, `@This().helper()`, or an instance, and a bare `helper()` call inside the container now emits no edge and navigates to `not_found`.
- A file whose only line terminator is a lone carriage return reports real line numbers instead of placing every symbol on line 1.
- A source file over the native byte limit reports a structured `sourceTooLarge` fallback reason in the build report instead of only a warning log, so the downgrade is visible to callers.
- C++ modules declared in module-interface files (`.cppm`, `.ixx`, `.mxx`) now resolve. Neither the C++ language definition nor default discovery claimed those extensions, so the declaring file was never indexed, a first-party `import foo;` stayed external, and the declaration was invisible to incremental invalidation.
- Rust `pub(in path)` items are module exports, and `pub(self)` stays file-local, including spaced spellings such as `pub ( self )`.
- Extension-pattern manifest matches are deterministic. Two files matching `*.csproj` in one directory resolved by filesystem order, so the package root differed per machine and a cached index built on one disagreed with another. Selection now prefers a manifest whose name matches its directory, then falls back to name order, and Rust declaring-file candidates are sorted the same way.
- Media sources survive document extraction. Markdown, MDX, and AsciiDoc dropped every `<source>` element along with image syntax, so a `<video><source src="./clip.webm">` lost its edge; only `srcset` candidates are excluded now.
- The language-definition fingerprint recorded `membersAreImplicitlyInScope` with the wrong default, so a language flipping that field could reuse a stale cache.

### Changed

- Cross-language behavior that used to be copied per language now lives in shared tables, with no change to indexing results: one trivia lexer masks comments and strings for every language, scope node types and base-clause shapes are declared in tables rather than inlined branches, import queries share one compiler-enforced capture vocabulary (`@stmt` plus `@from`, with optional `@alias`, `@wild`, `@iname`, `@def`, `@ns`, and `@type_kw`), document formats run one embedded-HTML extractor driven by a per-format opt-out table, and dynamic-import heuristics share one constant-path fold.
- Unqualified member lookup inside a type body is now opt-in per language and enabled for Java, C#, Kotlin, Swift, Ruby, and C++, which is the set whose runtimes resolve a bare member name.
- The native addon no longer ships Vue and Svelte grammars. Single-file components already indexed through the embedded JavaScript, TypeScript, HTML, and CSS grammars, so the addon's supported-language set drops to 20 ids with no change to `.vue` or `.svelte` results.
- The package util surface exports `extractDynamicImportSpecifiers(languageId, source, fromFile, projectRoot)` in place of the undocumented `extractJsTsDynamicSpecifiers`.

## [2.3.29] - 2026-09-20

### Added

- Go receiver method calls resolve. A Go `method_declaration` now publishes a `member_of` edge to its receiver type, so `b.GoHelper()` produces a resolved `calls` edge for value, pointer, and `var`-declared receivers, and `callers`, `callees`, and impact report those call sites. A same-named package function is never attributed to a method, and interface-typed or factory-assigned receivers still emit nothing.
- Python receiver member navigation resolves `self` and `cls` members, attributes assigned in `__init__`, unique members inherited from declared bases, and locals assigned from a direct constructor call (`svc = Service()` or `svc: Service = Service()`). Python now appears in `diagnostics.memberResolutionCoverage.receiverAwareLanguages`; factory-assigned and unannotated-parameter receivers stay unresolved.
- C# namespace aliases resolve to first-party files. `using X = Project.Namespace;` contributes a dependency edge to every file declaring that namespace in block or file-scoped form, and a namespace declared in exactly one file also binds the alias, so member access through it navigates. A split namespace keeps the alias unresolved, and an external namespace such as `System.Collections.Generic` stays external.
- C# positional record components are indexed as variable locals, matching Java records, and `extern alias X;` is recognized as a local namespace alias with no dependency edge.
- SCSS go-to-definition and find references resolve same-file declarations and uses, including `$variable` reads, `@include` mixin names, and `@extend %placeholder`. Namespaced `@use` members and cross-file SCSS navigation stay unresolved.
- TypeScript and TSX named function expressions, including named generator function expressions, bind their own name inside the function body, matching JavaScript. The name is not exported and does not resolve from a sibling statement.
- C++20 module declarations are indexed: `export module foo;` publishes the module name, a first-party `import foo;` resolves to the declaring file like a `#include`, and `import std;` stays external. The C++ grammar is pinned to the upstream revision that exposes the module nodes.
- SQL impact mapping is object level. A changed SQL object becomes a changed symbol and impacts only files that read it, with a symbol-level reason; an unreferenced object in the same file no longer fans out to those readers, and unmapped statements still fall back to file-level impact.

### Fixed

- The generated fixture test matrix is current again. `npm run bench:fixtures:check` failed on the cross-language `tests/languages/query-hygiene.test.ts` stem instead of comparing counts, so `docs/benchmarks/fixture-snapshot.md` reported 256 tests while the suites ran 477. The check now runs in CI, and the generated snapshot JSON is excluded from Prettier so the format and freshness gates stop contradicting each other.

### Changed

- `docs/language-parity.md` now groups its capability notes by surface instead of one flat list, and corrects claims that no longer matched the code: `this.member` navigation resolves, reduced-mode regex import recovery is JavaScript/TypeScript only, `exports` publishes type members only for languages whose query captures them, and the Vue and Svelte native-addon cells state that single-file-component indexing uses the embedded JS/TS, HTML, and CSS grammars. Node.js, Java/Kotlin, and .NET project-name verdicts and the Gradle ignore default are fixed.

## [2.3.28] - 2026-09-20

### Fixed

- Cross-file reference searches now include resolved named and default import declaration tokens across supported languages. They preserve exact source-name and local-alias roles when both names have the same spelling, exclude names in comments and string literals, retain multi-line Python imports, ignore raw multiline-string contents and preserve qualified imports across nested comments in reduced-mode Kotlin, and avoid duplicate rename edits. Native and reduced CommonJS destructuring now ignore commas inside nested defaults. Rename previews treat partial reference coverage as unsafe.
- TypeScript and JavaScript receiver-member navigation now resolves enum members and valid static class fields without treating initializer reads, nested method locals, or type-only aliases as runtime class members. Declaration extraction also keeps Zig `extern const` variables, PHP constants with initializers, and Python destructuring targets accurate.
- Successful reference results now report complete or partial indexed-candidate coverage separately from target-definition confidence, including parser, unresolved-import, and exact truncation reasons.
- Detailed review summaries now apply callsite limits after excluding definition, import, and re-export declarations, report `callsiteCoverage` when the bounded usage scan is partial, and keep affected file paths project-relative.
- Cached parser, native, and fallback-import diagnostics now rebase file paths when a project cache moves with its project tree.

## [2.3.27] - 2026-09-15

### Fixed

- A `#[path]` module now resolves `super` against the module that actually declares it in the crate module tree, so an undeclared or generated `.rs` file no longer owns it when a Cargo crate root is reachable. The result no longer depends on directory-entry order in that case. When there is no Cargo root, no crate root, no reachable owner, or the tree is truncated, the prior directory scan still applies. The tree covers every Cargo target, including binaries, tests, examples, benches, and the build script. Default `src/lib.rs` is included when `[lib] path` is absent and either `[lib]` is explicit or `autolib` is not `false`; default `src/main.rs` and `src/bin` follow `autobins`. An explicit `[[bin]]`, `[[example]]`, `[[test]]`, or `[[bench]]` table without `path` still uses Cargo's default file for that name when auto-discovery is off. Crate-root files resolve child modules from their containing directory. Conventional module files that leave `--root`, including through a symlink, are not walked. Raw-identifier modules such as `mod r#type;` use the unescaped name. Explicit crate-root `path` values are kept even when they do not end in `.rs`. A virtual workspace manifest (`[workspace]` without `[package]`) contributes no package targets. Owner, reachable, and crate-root maps identify files with `fileIdentityKey`, so a `#[path]` spelling that differs only by case still matches the indexed file on a case-insensitive filesystem. Concurrent lookups after the revalidation interval share one freshness sweep instead of each repeating every crate-path `stat`. `cfg`-gated declarations of the same module name stay distinct.
- When two reachable modules declare the same `#[path]` target, `super` stays unresolved instead of picking one.
- Certified `release` and `standalone-release` workflows retry GitHub artifact upload and download after transient artifact-service errors such as DNS `ENOTFOUND`. Native matrix jobs keep `fail-fast: false` and a 30-minute timeout. Failure-report uploads still run after a failed command. The standalone workflow stores package candidates under a distinct artifact name so it does not replace certified `release-candidates`. After a failed run, use **Re-run failed jobs** on the same Actions run so successful native artifacts are reused.

## [2.3.26] - 2026-09-13

### Fixed

- Standalone installation on Windows survives a directory that a scanner or a departing process still holds open. `install.ps1` and the installer library now retry the staged version-root move for about nine seconds instead of under one, and removals retry as well.
- The standalone bundle smoke now runs against the published version root instead of the staged copy that is about to be renamed, so running `node.exe` no longer blocks the move that follows it. A staged copy that cannot be removed afterwards no longer fails an install that already completed.

## [2.3.25] - 2026-09-13

### Fixed

- Language queries now match the loaded grammars, preserve supported declaration forms, and exclude false CommonJS and function-local exports.
- Default discovery includes registered language aliases. HTML queries ignore tag and attribute case, Python `__all__` respects module scope and complete static lists, and TypeScript declaration exports resolve through imports.
- Import resolution now preserves commented Python imports, nested Rust uses and confined `#[path]` targets, stylesheet-relative paths, and per-specifier type-only bindings. C/C++ typedef names survive nested declarators. Rust text recovery ignores macro bodies, and a Python import behind a multi-line conditional is not a module re-export.
- Module exports drop names declared inside a function body, lambda, or closure while keeping members of nested top-level types. C/C++ exports again include include-guarded declarations, plus namespace, template, and prototype declarations, and an aliased Rust `pub use` keeps the original member as its source.
- Links to registered alias files resolve, so an `<a href="page.xhtml">` target inside the project is a file edge instead of an external reference.
- Duplicate masking includes Ruby `load`/`autoload` and Zig `@cImport`, with native and fallback handling. Ruby literal `load` and `autoload` calls remain masked with trailing comments. Kotlin duplicate queries use the loaded grammar's `import` node.
- Java method-, constructor-, and lambda-local classes no longer publish module exports. Ruby extension aliases retain standard-library import classification.
- Rust path attributes now follow the declaring module's scope and inline directory, preserve `]` in path strings, and exclude visible test-only imports.
- TypeScript inline-only type imports have type-only graph edges, and reduced-mode re-exports retain type flags. C/C++ capture-only extraction keeps typedef names without leaking function-local or static exports.
- Python imports after same-line top-level assignments and calls remain module re-exports.
- Document links now exclude comments, front matter, conditional AsciiDoc content, image alt text, and indented code after thematic breaks or inside blockquotes. Nested lists and continuation links inside blockquotes retain their source coordinates. Two blank lines end list indentation, and unclosed HTML comments mask the remaining document.
- Native query caches are bounded and release per-language capacity on eviction. Fallback diagnostics distinguish unavailable parsers from empty queries, name each fallback extraction path, and warn when a source language has no native grammar. `codegraph doctor` lists supported graph-only languages.
- Go-to-definition and references now resolve C# local functions from sibling statements and Go generic type parameters within their own declaration. C++ nested namespaces and unions are type symbols, and C++ concepts and preprocessor macros bind in the same file.
- Standard-library imports are classified from every registered extension of a language, so `.csx`, `.ktm`, and `.pyi` files no longer report their standard library as unresolved.
- Rust file graphs resolve `#[path]` modules declared inside inline modules, omit `#[cfg(test)]` modules when another attribute follows, and resolve `super` from a path-attributed module relative to its declaring module.
- A C include macro no longer creates a dependency, `#include HEADER` resolves again, a Ruby `load`/`autoload` argument must be a complete literal to be masked from duplicate scans, and a qualified Python `case module.CONST:` value no longer creates locals.
- Python module-level import detection agrees between native and reduced extraction, including an import after a multi-line parenthesized statement. `.h` classification treats `class`, `template`, and similar words used as plain C identifiers as C.
- Import-binding extraction reports the same fallback reason as graph extraction, so `native: "off"` no longer reports reduced mode for a language without regex recovery.
- Rust graph extraction keeps conditional `#[path]` modules with the same module name distinct. TypeScript type-only imports tolerate comments and compact `type{...}` clauses, and C header classification recognizes function calls that use C++ keywords as C identifiers.

## [2.3.24] - 2026-09-10

### Fixed

- `codegraph duplicates` now reuses a fresh project index when its duplicate scan glob filters change.

## [2.3.23] - 2026-09-09

### Fixed

- `codegraph duplicates` now removes import declarations and directives from every supported import syntax before matching duplicate units.

## [2.3.22] - 2026-09-09

### Added

- Exported `orientCodegraphWithSession` and `getCodegraphPacketWithSession` from the public agent entrypoint (`@lzehrung/codegraph-core/agent` and `@lzehrung/codegraph/agent`) for shared-session orientation and packet retrieval.

### Changed

- Shortened the bundled Codegraph skill around agent tool choice, task order, and safety checks. Detailed command and server contracts remain in the CLI and MCP references.
- MCP `get_symbol` now resolves its target without computing discarded explanation context or re-reading SQL sources. Target matching and ambiguity handling are unchanged.

### Fixed

- Detailed call hierarchy edges now resolve direct identifiers through lexical scope at the callsite. Nested declarations and local bindings no longer incorrectly target same-named module locals or imports.
- The `release` action now moves `[Unreleased]` notes into the new version automatically and includes them in its release commit. A separate changelog preparation commit is no longer required.
- Indexed text search now ranks complete-term candidates before bounded partial candidates, so a later exact match is not hidden by path-ordered SQL retrieval. Search responses separately disclose bounded indexed-text candidate omissions and lower-bound counts.
- Long indexed-text queries no longer exceed SQLite parameter or expression-depth limits. Retrieval keeps all terms and prioritizes complete matches before capped partial matches.
- Changing or reordering resolution hints, TypeScript `baseUrl`/`paths` (including `extends`), or workspace package exports now keeps cached import targets and graph edges consistent. This also applies when `resolveNodeModules` is disabled. Existing affected caches rebuild before reuse.
- Type hierarchy now excludes generic arguments and enclosing-type qualifiers from inheritance edges. Generic and qualified Java superclasses now retain their `extends` edge.
- Long-lived agent sessions now detect configuration-only changes before reusing a snapshot. Resolution, language, discovery, and ignore-rule changes now report stale state or refresh automatically according to the session freshness policy. Failed configuration checks report stale state without repeated automatic rebuilds or raw filesystem paths in the reason. Freshness respects `useConfig: false` without ignoring language config or ignore files.
- Path-only search and session file discovery now track lightweight file signatures before full project loading, allowing file additions, deletions, and renames to refresh automatically without forcing semantic indexing. Freshness checks also detect deletions during initial signature capture.

### Security

- Updated transitive Hono to 4.13.7 to clear three production security advisories.

## [2.3.21] - 2026-09-05

### Fixed

- Whole-project `codegraph index` now reuses Git-aware incremental discovery instead of resolving and discarding a separate CLI file list.
- Git candidate discovery now remains enabled when the project root is also the gitignore root, avoiding a full filesystem walk for ordinary whole-project indexes.
- Published builds now start the configured native worker pool. The bundled CLI previously left `--workers` ineffective because Piscina could not locate its worker from esbuild's ESM output.
- `codegraph init` and `codegraph sync` name post-index work in progress output instead of appearing to hang after the build completes.

### Changed

- `--report` names incremental preamble and manifest substeps so cold-index time is attributable to file identity, config hashing, Git, cache, and manifest work.
- `codegraph init` and `codegraph sync` reuse the config hash that their index build persisted, avoiding a redundant hash within the same command.
- Index builds share config, source, and metadata discovery within one operation. Git-backed config hashing reads root manifests and applicable ignore files without a recursive config scan.

## [2.3.19] - 2026-09-04

### Fixed

- `callers` now reports method invocations on a proven receiver (`this.m()`, `$this->m()`, `self::m()`, `const l = new Lib(); l.target()`), including inherited members. `this`/`$this`/`self` walk `extends`, `implements`, `trait`, and `mixin`; `super`/`base`/`parent` follow class `extends` ancestors only. Those sites previously resolved through `goto` but stored no `calls` edge. An unproven receiver still emits no edge. Ruby `super` is a same-name keyword, not a receiver. Go receiver methods remain a documented gap because Go declares methods outside the receiver type ([#341](https://github.com/lzehrung/codegraph/pull/341)).

## [2.3.18] - 2026-09-04

### Changed

- Thin snapshot hydrate now expands star-kind imports after loading SQLite module bodies, then freezes the in-memory index. Disk cache rows are stored before that expansion, so skipping it made incremental updates throw when they tried to mutate frozen imports.
- Index manifests are now compact JSON. Pretty-print (`JSON.stringify(..., null, 2)`) made the on-disk index `manifest.json` larger without changing load, which uses `JSON.parse`. Pretty files from earlier versions continue to work.

## [2.3.17] - 2026-09-04

### Changed

- Incremental index updates now record `snapshot-write` in `--report` timings, matching the full-build persistence steps. A one-file refresh previously rewrote the whole project snapshot without naming or timing that cost.
- Project snapshots no longer embed every parsed module. Unchanged module bodies hydrate from the SQLite disk cache; JSON stubs and other non-cache rows stay in the thin snapshot. A one-file refresh no longer re-serializes the full module corpus. Version 10 snapshots that still embed module bodies continue to load.

## [2.3.16] - 2026-09-03

### Added

- `codegraph orient` now supports `--report` and `--report-file`, matching other agent commands.

### Changed

- `codegraph mcp serve` (and `codegraph server start`, which spawns it) now warms the base session cache at startup by default, matching the old `--warmup` behavior. Previously startup was lazy by default, so an agent's first MCP tool call paid for cold discovery and building; on a large project that could exceed a client's tool-call timeout before the server ever produced a result. Pass `--no-warmup` for the old lazy startup, or `--warmup-symbols` to also warm the detailed symbol graph. Programmatic callers that supply their own `session` to `serveCodegraphMcp`/`startCodegraphMcpHttpServer` keep the previous lazy default unless they pass `warmup` explicitly.
- The default MCP per-tool execution deadline (`mcpToolTimeoutMs`) dropped from 30 minutes to 5 minutes. A stuck tool call previously held its concurrency slot for up to 30 minutes; 5 minutes is generous for any real Codegraph query while surfacing a hang far sooner. This is independent of `httpBodyTimeoutMs` (still 30 seconds), which only bounds receiving the HTTP request body.
- Index builds now name each post-parse persistence phase (`Writing disk cache`, `Resolving workspace manifests`, `Writing index manifest`, `Finalizing project graph`, `Writing project snapshot`) instead of leaving progress frozen at the last file count once parsing finishes. `--report` timings now include a `steps` array covering `persist-cache`, `workspace-manifests`, `index-manifest`, `finalize`, and `snapshot-write` durations.
- Progress lines that carry a file count now show elapsed time for the current phase, for example `[Progress] Resolving workspace manifests: 41/41 files. (5s)`. Applies to both the interactive spinner and redirected log output.

### Fixed

- The `Writing disk cache` post-parse phase no longer reports or times a persistence step when the cache mode is not `disk`. Every cacheable file still produces a pending cache-write entry regardless of mode, so this phase previously fired (and misleadingly named itself "disk") even with `--cache off` or `--cache memory`.
- Reused `--report` objects no longer accumulate stale post-parse persistence steps (`persist-cache`, `workspace-manifests`, `index-manifest`, `finalize`, `snapshot-write`) from a prior build. A caller that reuses one `BuildReport` object across builds - for example an MCP session's `buildOptions.report` across `refresh_index` calls - previously saw these steps pile up in `timings.steps`.
- Redirected log progress no longer prints a duplicate line when a phase change and a milestone count land on the same update, for example printing only `[Progress] Writing disk cache: 41/41 files. (0ms)` instead of that line preceded by a separate `[Progress] Writing disk cache.` line.

## [2.3.15] - 2026-09-03

### Changed

- Cold index progress now names file-cache checks after discovery. The spinner used to stay on `Checking project metadata files` while Git signatures, SQLite cache probes, and worker startup ran, so a cold init looked stuck on metadata after file listing had already finished. `--report` timings now include `cacheProbeMs` and a `cache-probe` step.

### Fixed

- Project metadata discovery no longer realpaths every ancestor directory of Git-listed data files. Only directories whose names can be project metadata (`.idea`, `App.xcodeproj`) are probed.
- Reused `--report` objects no longer keep leftover `cacheProbeMs` after a later build skips cache probes.
- Windows CLI processes no longer abort after a successful warm `explore` on Node 24. The second query printed a valid result, then libuv asserted `UV_HANDLE_CLOSING` while sqlite, native, or worker handles were still closing and the process exited `3221226505`. The CLI now lets those handles finish closing before the process exits.

## [2.3.14] - 2026-09-03

### Fixed

- A persisted detailed symbol graph is no longer treated as corrupt because it contains extra edges beyond the basic graph. The second `explore` in the Windows package funnel rebuilt that sidecar, printed a valid result, then aborted during process teardown (`UV_HANDLE_CLOSING`).
- Git ignore-file listing no longer walks gitignored trees looking for nested `.gitignore` files. After Git lists tracked and untracked candidates, discovery stats `.gitignore` only on those files' ancestor directories. A Python repo with a large gitignored data tree timed out on `Listing Git ignore files` even though file listing had already finished, because `git ls-files --others --ignored` descended into that tree.

## [2.3.13] - 2026-09-02

### Added

- `--report` index timings now include optional `gitListMs`, `filesystemScanMs`, and a `steps` list of named discovery durations so a slow cold init can be diagnosed without guessing which listing hung. Reusing the same report object replaces `sourceDiscoveryMs`, `metadataDiscoveryMs`, and those listing fields for the current build instead of keeping leftover values from a step that did not run.

### Changed

- Cold discovery progress now names Git listing, ignore-file listing, and filesystem scan fallback. A long sit used to stay on `Discovering source files` until Git returned; the spinner now says which listing is running. A timeout during file or ignore listing warns before the filesystem scan and records that unfinished listing in `--report` `steps`. Timeouts from earlier Git probes do not record a `git-list` step.

## [2.3.12] - 2026-09-02

### Fixed

- Source discovery no longer stats every Git-listed file when looking for directory symlinks. A Python repo with thousands of JSON or CSV files paid one `lstat` per data file during the symlink probe; those files are skipped, while Git mode 120000 still screens extension-bearing directory links.

## [2.3.11] - 2026-09-02

### Fixed

- Disk cache no longer retries an unsupported `node:sqlite` runtime. Node builds below 22.16 load the module but omit statement APIs Codegraph needs, so a default-on disk cache previously reopened the database and printed a stack on every cache access. The run now disables disk cache after one in-memory probe and prints one warning.
- Package funnel install no longer hangs on Windows GitHub runners. Isolated npm used to install drive-qualified tarballs from a different volume through an empty cache, so Git tar treated the drive letter as a remote host and npm fetched every native platform packument until the 300s budget killed the job. The funnel now copies candidates onto the isolation volume, prefers the local cache, and restricts optional natives to the host OS and CPU.

## [2.3.10] - 2026-09-01

### Fixed

- Source and metadata discovery no longer resolve a physical path for Git candidates the project excludes. A project holding a large untracked or ignored tree, such as a Python virtualenv, paid one filesystem syscall per excluded file: a 20,000-file virtualenv spent 1.68s in discovery to return 7 source files, and now spends 0.48s.
- `orient`, `explore`, `search`, and other agent-session commands now report counted discovery work. Cold discovery previously printed one `Discovering source files` line and no further output until it finished, which was indistinguishable from a hang.
- `Built project index: N files in X` now measures the whole index operation, including discovery. It previously started timing at the first parsed file, so a build that spent minutes discovering files and seconds parsing them reported only the seconds.

## [2.3.9] - 2026-09-01

### Added

- `--dynamic-import-heuristics` now uses shared language adapters for top-level and embedded code, and Python dependency graphs can add heuristic edges for static-string `importlib.import_module(...)` and `__import__(...)` calls.

### Changed

- Header language classification no longer samples `.h` bytes when C and C++ would produce the same result, so native-worker eligibility and SQL corpus filters skip those reads.
- Query indexing, duplicate analysis, lazy symbols, and package-resolution paths classify from source text they already hold. Go, Java, and Kotlin package names reuse retained parsed source.

## [2.3.8] - 2026-08-31

### Changed

- Cold discovery progress starts before agent-session file planning, so `Discovering source files` appears before symlink and source-path checks. Warm full-cache checks stay quiet.

## [2.3.7] - 2026-08-31

### Changed

- Cold discovery lists `.gitignore` sources through Git instead of statting every candidate ancestor, and reports source and metadata discovery time when a caller supplies a build report.

## [2.3.6] - 2026-08-31

### Changed

- `orient` now lists each focus path once and gives one `codegraph packet get <path>` example.
- `explore` no longer repeats its first follow-up as `Recommended next:`.
- Top-level CLI help and agent guidance start with `orient`, then direct search and navigation commands.

## [2.3.5] - 2026-08-31

### Changed

- Clarified `explore` as one hybrid search plus context from top results, not a planner or runtime proof.
- Agent, CLI, MCP, and library guidance now prefer `orient`, search, references, and call hierarchy before `explore`.

## [2.3.4] - 2026-08-30

### Changed

- Cold index progress now identifies source and metadata discovery, with completed path-check counts when available.

### Fixed

- Release-candidate package funnels now skip lifecycle scripts while installing certified tarballs, avoiding Windows install timeouts.

## [2.3.3] - 2026-08-30

### Changed

- Release package smoke now inspects certified tarballs directly, reuses extracted file records,
  prefers the npm cache, and leaves temporary installs for ephemeral runner cleanup.
- Disk cache writes copy only module fields whose paths change; cache reads transform their
  private parsed payload in place instead of deep-cloning every module.
- Worker-eligible cold builds now construct reference bloom filters in native extraction workers,
  parallelizing identifier hashing instead of doing it on the main thread. Automatic native worker
  sizing now caps at eight threads and preserves system capacity by default.
- Native language extraction now attempts one parsed-tree traversal for imports, exports, locals,
  and import bindings. It keeps independent traversals when the combined query cannot safely run.
- Project metadata discovery now reuses the Git file listing that source discovery already
  produced and omits Git-ignored manifests. An explicitly requested Git-ignored root keeps the
  filesystem fallback and can return ignored metadata.
- Query index preparation now runs in-process for small batches and only starts a worker pool
  once a batch is large enough to amortize thread startup, so incremental updates and small
  projects no longer pay for spawning and tearing down worker threads. Hosts that resolve to a
  single worker always prepare in-process, since one worker pays the startup cost without
  parallelizing anything.

### Fixed

- Duplicate fingerprints no longer depend on the host Node build's Unicode version. The
  TypeScript tokenizer read Unicode property escapes while the native tokenizer is pinned to
  Unicode 16, so on Node builds carrying newer Unicode data the two disagreed on characters such
  as U+088F and the same file fingerprinted differently with and without the native addon. The
  TypeScript grammar now comes from generated ranges pinned to the native tokenizer's version,
  and the duplicate-unit cache revision moves with it so units tokenized by the previous grammar
  are recomputed rather than reused.
- `packages/codegraph-native/Cargo.lock` is committed instead of ignored, so the published native
  binaries build from a reproducible dependency graph.
- Windows package smoke forces drive-qualified tarball paths to be local archives, preventing
  Git for Windows tar from treating the drive letter as a remote archive host.

## [2.3.2] - 2026-08-28

### Changed

- Clean disk-cache builds now skip module lookups when the cache database does not exist, while
  preserving per-file miss accounting ([#302](https://github.com/lzehrung/codegraph/pull/302)).

## [2.3.1] - 2026-08-28

### Changed

- Release candidate assembly now runs only source-quality checks and one package build, leaving
  tests, security, fixture, and package certification to their dedicated release jobs
  ([#301](https://github.com/lzehrung/codegraph/pull/301)).

### Fixed

- The certified release workflow now generates and validates its final committed lock under Node
  22/npm 10, matching the minimum supported CI runtime
  ([#300](https://github.com/lzehrung/codegraph/pull/300)).

## [2.3.0] - 2026-08-28

### Changed

- MCP tool responses now use compact JSON, `explore` omits source by default, and follow-ups are
  deduplicated and limited to callable MCP tools
  ([#286](https://github.com/lzehrung/codegraph/pull/286)).
- CLI help and validation are grouped more clearly, dependency traversal is bounded by default,
  graph JSON is deterministic, and long index checks emit a delayed progress heartbeat
  ([#287](https://github.com/lzehrung/codegraph/pull/287)).
- Detailed graph cache comparison now avoids temporary edge maps and repeated string allocation
  ([#290](https://github.com/lzehrung/codegraph/pull/290)).

### Fixed

- Pinned standalone release-script lock generation and validation to npm 10.9.2.

### Removed

- Removed four unused low-level facade exports and added a deterministic snapshot guard for future
  public API changes ([#288](https://github.com/lzehrung/codegraph/pull/288)).

## [2.2.3] - 2026-08-28

### Changed

- Cold discovery now uses Git-aware file enumeration, cached repository facts, grouped ignore
  matching, and bounded symlink screening. On the measured Unreal project, discovery fell from
  26.1 seconds to 1.0-1.4 seconds with the same 3,841 files
  ([#293](https://github.com/lzehrung/codegraph/pull/293),
  [#297](https://github.com/lzehrung/codegraph/pull/297)).
- Project-local state now lives under one `.codegraph/` directory, with disk caches in
  `.codegraph/cache/index-v1/`. Existing project and repository caches migrate automatically
  ([#296](https://github.com/lzehrung/codegraph/pull/296)).

### Fixed

- Release commits now normalize and verify the exact lockfile immediately before staging it,
  preventing later manifest or publication steps from committing a host-pruned dependency graph
  ([#294](https://github.com/lzehrung/codegraph/pull/294)).

## [2.2.2] - 2026-08-27

### Changed

- Stabilized cache implementation fingerprints, reused hydrated snapshots without cloning, and
  reported cache invalidation causes more clearly
  ([#283](https://github.com/lzehrung/codegraph/pull/283)).
- Reduced index and navigation work while preserving nested tsconfig aliases and resolved re-export
  targets ([#292](https://github.com/lzehrung/codegraph/pull/292)).

### Fixed

- Restored optional emnapi lockfile entries required by clean installs and added a pre-publication
  `npm ci` lockfile gate
  ([#289](https://github.com/lzehrung/codegraph/pull/289),
  [#291](https://github.com/lzehrung/codegraph/pull/291)).

## [2.2.1] - 2026-08-27

### Fixed

- Corrected Markdown link checks for aliased project roots and kept cached symlink hints confined to
  the requested root.

## [2.2.0] - 2026-08-26

### Added

- Added `codegraph server start|status|stop` for one project-local, loopback-only MCP HTTP server,
  with health checks, per-user credentials, startup diagnostics, and explicit restart behavior
  ([#281](https://github.com/lzehrung/codegraph/pull/281)).

### Changed

- Added columnar native syntax-tree encoding and removed a redundant parse
  ([#276](https://github.com/lzehrung/codegraph/pull/276)).
- Reduced native addon loading, hashing, and worker startup on warm and incremental runs, and removed
  cached addon versions unused for one month
  ([#278](https://github.com/lzehrung/codegraph/pull/278)).
- Enforced `@typescript-eslint/no-unused-vars` as an error with `^_` ignore patterns.

### Removed

- Removed the inert non-native parser seam, unread extraction parameters, and leftover declarations
  that no code used. Existing caches rebuild once after the fingerprint change
  ([#277](https://github.com/lzehrung/codegraph/pull/277)).

### Fixed

- Removed an unreachable `parseAgentSqlHandle` branch that could have skipped decoding.
- Retried transient Windows filesystem failures during standalone installation and restored a
  clean-installable npm lockfile.

## [2.1.2] - 2026-08-19

### Fixed

- Repaired CLI and artifact contracts: SQLite artifacts tolerate unsigned nodes, validation errors consistently use exit code `2`, documented MCP idle timeout parsing works, and graph output/cache options are applied consistently ([#269](https://github.com/lzehrung/codegraph/pull/269)).
- Restored TSX, Python package, JVM, inherited-tsconfig, Unicode search, and rename-preview semantic behavior; agent outputs now preserve freshness and bounded-result metadata ([#270](https://github.com/lzehrung/codegraph/pull/270)).
- Made MCP malformed input, unknown tools, cancellation, HTTP concurrency, artifact serialization, and SQLite authorization report correct, safe protocol behavior ([#271](https://github.com/lzehrung/codegraph/pull/271)).
- Corrected impact/review severity, omissions, truncation, fan-out, and Git-diff handling; hardened portable cache, sidecar, worker, and query-index behavior ([#272](https://github.com/lzehrung/codegraph/pull/272), [#273](https://github.com/lzehrung/codegraph/pull/273)).
- Hardened resumable release publication, installer rollback and TOML ownership, native staging, and CI contract coverage ([#274](https://github.com/lzehrung/codegraph/pull/274)).
- Allowed recursive read-only SQLite queries without permitting writes.

## [2.1.1] - 2026-08-19

### Fixed

- Made cache identities root- and implementation-aware, prevented stale cross-project reuse, and kept resolver, native, and query-index caches valid across updates ([#261](https://github.com/lzehrung/codegraph/pull/261), [#268](https://github.com/lzehrung/codegraph/pull/268)).
- Stabilized CLI output and public API documentation, restored parsed-cache insertion, and improved impact/review result accuracy ([#253](https://github.com/lzehrung/codegraph/pull/253)).
- Preserved Unicode identifier behavior in duplicate fingerprints and navigation, and bounded MCP body/session/query resources.

## [2.1.0] - 2026-08-14

### Changed

- Published certified packages through npm trusted publishing and made public npm installation the primary documented workflow ([#249](https://github.com/lzehrung/codegraph/pull/249)).

## [2.0.6] - 2026-08-11

### Fixed

- Corrected cache identity and project confinement, cross-language semantic resolution, impact ranking, capped-result metadata, and native CI coverage across the full-system review ([#246](https://github.com/lzehrung/codegraph/pull/246)).

## [2.0.5] - 2026-08-11

### Changed

- Discounted medium-confidence member references in impact/review risk ranking and reported limited member-resolution coverage ([#245](https://github.com/lzehrung/codegraph/pull/245)).

## [2.0.4] - 2026-08-10

### Added

- Added navigation, graph, and type-hierarchy coverage for class fields, Java/C# records, PHP/Ruby inheritance, Python match bindings, Rust grouped imports, Go embedding, and several SQL, RST, AngularJS, Swift, and C# constructs ([#237](https://github.com/lzehrung/codegraph/pull/237), [#238](https://github.com/lzehrung/codegraph/pull/238), [#239](https://github.com/lzehrung/codegraph/pull/239), [#240](https://github.com/lzehrung/codegraph/pull/240), [#241](https://github.com/lzehrung/codegraph/pull/241), [#242](https://github.com/lzehrung/codegraph/pull/242), [#243](https://github.com/lzehrung/codegraph/pull/243), [#244](https://github.com/lzehrung/codegraph/pull/244)).

## [2.0.3] - 2026-08-09

### Added

- Accepted qualified symbol paths in navigation commands ([#236](https://github.com/lzehrung/codegraph/pull/236)).

## [2.0.2] - 2026-08-09

### Fixed

- Included the core package in standalone releases and documented core-library workflows.

## [2.0.1] - 2026-08-09

### Fixed

- Certified planned release package versions before publication.

## [2.0.0] - 2026-08-09

### Added

- Published `@lzehrung/codegraph-core` as the slim library install (graphs/indexer/impact/agent helpers) without MCP SDK, installer-only deps, or viewer/skill assets.

### Breaking Changes

- Narrowed the root `@lzehrung/codegraph` export to core library primitives (indexing, graphs, impact, `CodeReviewSession`, SQLite/SQL, chunking, duplicates, drift, review, config, languages, native checks, and indexer `query*` aliases).
- Moved agent-shaped APIs (`createAgentSession`, explore/orient/search/explain/packet/file-view helpers, semantic hierarchy/rename/refactor helpers, and `tool_*` wrappers) to `@lzehrung/codegraph/agent`.
- Moved MCP handlers/server (`createCodegraphMcpHandlers`, `listCodegraphMcpTools`, `serveCodegraphMcp`) to `@lzehrung/codegraph/mcp`.
- Stopped exporting `formatAgentFollowUpAsCli` / `formatAgentFollowUpsAsCli` from public package entry points.
- Relocated package identity helpers from `src/cli/package-info.ts` to `src/util/package-info.ts` (internal path only).

### Migration

- Library-only consumers should install `@lzehrung/codegraph-core` (and its `./agent` subpath) instead of the full CLI/MCP package.
- Replace root imports of agent APIs with `@lzehrung/codegraph/agent` or `@lzehrung/codegraph-core/agent`.
- Replace root imports of MCP APIs with `@lzehrung/codegraph/mcp`.
- Import `toolFollowUp` / `AgentFollowUp` from the agent entrypoint when needed; do not depend on CLI follow-up string formatters.

## [1.8.111] - 2026-08-05

### Added

- `codegraph viewer` can load a current project graph automatically through the validated disk cache, without requiring an exported JSON file first ([#209](https://github.com/lzehrung/codegraph/pull/209)).

## [1.8.110] - 2026-08-04

### Changed

- Migrated the MCP server runtime to the Model Context Protocol TypeScript SDK v2 ([#208](https://github.com/lzehrung/codegraph/pull/208)).

## [1.8.109] - 2026-08-04

### Changed

- Improved graph viewer selection usability ([#206](https://github.com/lzehrung/codegraph/pull/206)).

## Earlier releases

See the [GitHub Releases](https://github.com/lzehrung/codegraph/releases) page for certified package versions, native package counterparts, checksums, and standalone preview assets.

[Unreleased]: https://github.com/lzehrung/codegraph/compare/v3.19.1...HEAD
[3.19.1]: https://github.com/lzehrung/codegraph/releases/tag/v3.19.1
[3.19.0]: https://github.com/lzehrung/codegraph/releases/tag/v3.19.0
[3.18.1]: https://github.com/lzehrung/codegraph/releases/tag/v3.18.1
[3.18.0]: https://github.com/lzehrung/codegraph/releases/tag/v3.18.0
[3.17.0]: https://github.com/lzehrung/codegraph/releases/tag/v3.17.0
[3.16.0]: https://github.com/lzehrung/codegraph/releases/tag/v3.16.0
[3.15.0]: https://github.com/lzehrung/codegraph/releases/tag/v3.15.0
[3.14.1]: https://github.com/lzehrung/codegraph/releases/tag/v3.14.1
[3.14.0]: https://github.com/lzehrung/codegraph/releases/tag/v3.14.0
[3.13.0]: https://github.com/lzehrung/codegraph/releases/tag/v3.13.0
[3.12.1]: https://github.com/lzehrung/codegraph/releases/tag/v3.12.1
[3.12.0]: https://github.com/lzehrung/codegraph/releases/tag/v3.12.0
[3.11.0]: https://github.com/lzehrung/codegraph/releases/tag/v3.11.0
[3.10.1]: https://github.com/lzehrung/codegraph/releases/tag/v3.10.1
[3.10.0]: https://github.com/lzehrung/codegraph/releases/tag/v3.10.0
[3.9.0]: https://github.com/lzehrung/codegraph/releases/tag/v3.9.0
[3.8.0]: https://github.com/lzehrung/codegraph/releases/tag/v3.8.0
[3.7.0]: https://github.com/lzehrung/codegraph/releases/tag/v3.7.0
[3.6.1]: https://github.com/lzehrung/codegraph/releases/tag/v3.6.1
[3.6.0]: https://github.com/lzehrung/codegraph/releases/tag/v3.6.0
[3.5.0]: https://github.com/lzehrung/codegraph/releases/tag/v3.5.0
[3.4.0]: https://github.com/lzehrung/codegraph/releases/tag/v3.4.0
[3.3.2]: https://github.com/lzehrung/codegraph/releases/tag/v3.3.2
[3.3.1]: https://github.com/lzehrung/codegraph/releases/tag/v3.3.1
[3.3.0]: https://github.com/lzehrung/codegraph/releases/tag/v3.3.0
[3.2.1]: https://github.com/lzehrung/codegraph/releases/tag/v3.2.1
[3.2.0]: https://github.com/lzehrung/codegraph/releases/tag/v3.2.0
[3.1.3]: https://github.com/lzehrung/codegraph/releases/tag/v3.1.3
[3.1.2]: https://github.com/lzehrung/codegraph/releases/tag/v3.1.2
[3.1.1]: https://github.com/lzehrung/codegraph/releases/tag/v3.1.1
[3.1.0]: https://github.com/lzehrung/codegraph/releases/tag/v3.1.0
[3.0.1]: https://github.com/lzehrung/codegraph/releases/tag/v3.0.1
[3.0.0]: https://github.com/lzehrung/codegraph/releases/tag/v3.0.0
[2.4.0]: https://github.com/lzehrung/codegraph/releases/tag/v2.4.0
[2.3.31]: https://github.com/lzehrung/codegraph/releases/tag/v2.3.31
[2.3.30]: https://github.com/lzehrung/codegraph/releases/tag/v2.3.30
[2.3.29]: https://github.com/lzehrung/codegraph/releases/tag/v2.3.29
[2.3.28]: https://github.com/lzehrung/codegraph/releases/tag/v2.3.28
[2.3.27]: https://github.com/lzehrung/codegraph/releases/tag/v2.3.27
[2.3.26]: https://github.com/lzehrung/codegraph/releases/tag/v2.3.26
[2.3.25]: https://github.com/lzehrung/codegraph/releases/tag/v2.3.25
[2.3.24]: https://github.com/lzehrung/codegraph/releases/tag/v2.3.24
[2.3.23]: https://github.com/lzehrung/codegraph/releases/tag/v2.3.23
[2.3.22]: https://github.com/lzehrung/codegraph/releases/tag/v2.3.22
[2.3.21]: https://github.com/lzehrung/codegraph/releases/tag/v2.3.21
[2.3.19]: https://github.com/lzehrung/codegraph/releases/tag/v2.3.19
[2.3.18]: https://github.com/lzehrung/codegraph/releases/tag/v2.3.18
[2.3.17]: https://github.com/lzehrung/codegraph/releases/tag/v2.3.17
[2.3.16]: https://github.com/lzehrung/codegraph/releases/tag/v2.3.16
[2.3.15]: https://github.com/lzehrung/codegraph/releases/tag/v2.3.15
[2.3.14]: https://github.com/lzehrung/codegraph/releases/tag/v2.3.14
[2.3.13]: https://github.com/lzehrung/codegraph/releases/tag/v2.3.13
[2.3.12]: https://github.com/lzehrung/codegraph/releases/tag/v2.3.12
[2.3.11]: https://github.com/lzehrung/codegraph/releases/tag/v2.3.11
[2.3.10]: https://github.com/lzehrung/codegraph/releases/tag/v2.3.10
[2.3.9]: https://github.com/lzehrung/codegraph/releases/tag/v2.3.9
[2.3.8]: https://github.com/lzehrung/codegraph/releases/tag/v2.3.8
[2.3.7]: https://github.com/lzehrung/codegraph/releases/tag/v2.3.7
[2.3.6]: https://github.com/lzehrung/codegraph/releases/tag/v2.3.6
[2.3.5]: https://github.com/lzehrung/codegraph/releases/tag/v2.3.5
[2.3.4]: https://github.com/lzehrung/codegraph/releases/tag/v2.3.4
[2.3.3]: https://github.com/lzehrung/codegraph/releases/tag/v2.3.3
[2.3.2]: https://github.com/lzehrung/codegraph/releases/tag/v2.3.2
[2.3.1]: https://github.com/lzehrung/codegraph/releases/tag/v2.3.1
[2.3.0]: https://github.com/lzehrung/codegraph/releases/tag/v2.3.0
[2.2.3]: https://github.com/lzehrung/codegraph/releases/tag/v2.2.3
[2.2.2]: https://github.com/lzehrung/codegraph/releases/tag/v2.2.2
[2.2.1]: https://github.com/lzehrung/codegraph/releases/tag/v2.2.1
[2.2.0]: https://github.com/lzehrung/codegraph/releases/tag/v2.2.0
[2.1.2]: https://github.com/lzehrung/codegraph/releases/tag/v2.1.2
[2.1.1]: https://github.com/lzehrung/codegraph/releases/tag/v2.1.1
[2.1.0]: https://github.com/lzehrung/codegraph/releases/tag/v2.1.0
[2.0.6]: https://github.com/lzehrung/codegraph/releases/tag/v2.0.6
[2.0.5]: https://github.com/lzehrung/codegraph/releases/tag/v2.0.5
[2.0.4]: https://github.com/lzehrung/codegraph/releases/tag/v2.0.4
[2.0.3]: https://github.com/lzehrung/codegraph/releases/tag/v2.0.3
[2.0.2]: https://github.com/lzehrung/codegraph/releases/tag/v2.0.2
[2.0.1]: https://github.com/lzehrung/codegraph/releases/tag/v2.0.1
[2.0.0]: https://github.com/lzehrung/codegraph/releases/tag/v2.0.0
[1.8.111]: https://github.com/lzehrung/codegraph/releases/tag/v1.8.111
[1.8.110]: https://github.com/lzehrung/codegraph/releases/tag/v1.8.110
[1.8.109]: https://github.com/lzehrung/codegraph/releases/tag/v1.8.109
