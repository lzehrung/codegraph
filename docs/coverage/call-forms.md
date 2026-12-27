# Call-form coverage matrix

Generated from the cell tables in `tests/call-form-matrix/languages/` by `tests/call-form-matrix.report.test.ts`. Regenerate with `UPDATE_CALL_FORM_REPORT=1 npx vitest run tests/call-form-matrix.report.test.ts`.

Each cell is one language and one call form: a small project, a use site, the declaration it must resolve to (or `not_found`), and a same-named decoy declaration it must not resolve to. A cell passes when `goToDefinition`, `findReferences`, and the detailed call graph agree on the use site, the decoy is excluded, and three metamorphic checks hold: an unrelated same-named file elsewhere changes nothing, a warm disk-cache build matches a cold build after each of a sequence of file mutations, and, where the cell gives one, moving the declaration moves the answer with it. A language/call-form pair can carry more than one cell; the table below shows the worst status among them. `docs/plans/2026-09-28-unified-name-resolution.md` Step 1 is the design source.

Status key:

- Covered = the cell passes today.
- Known gap = the cell fails today; tracked with `it.fails` so it flips visibly once fixed.
- Omitted = the language has no idiomatic form for this call shape; see "Omitted call forms" below for the reason.

| Language   | Bare call | Qualified/namespace call | This/self member call | Typed-local receiver | Static/type receiver | Construction | Imported/aliased name | Overload by argument count | Inherited member | Super/base call | Typed parameter | Bare field | This/self field | Constructor property | Inherited field | Typed loop | Constructed local | Member read | Untyped shadow |
| ---------- | --------- | ------------------------ | --------------------- | -------------------- | -------------------- | ------------ | --------------------- | -------------------------- | ---------------- | --------------- | --------------- | ---------- | --------------- | -------------------- | --------------- | ---------- | ----------------- | ----------- | -------------- |
| TypeScript | Covered   | Covered                  | Covered               | Covered              | Covered              | Covered      | Covered               | Covered                    | Covered          | Covered         | Covered         | Omitted    | Covered         | Covered              | Covered         | Omitted    | Covered           | Covered     | Covered        |
| TSX        | Covered   | Covered                  | Covered               | Covered              | Covered              | Covered      | Covered               | Covered                    | Covered          | Covered         | Covered         | Omitted    | Covered         | Covered              | Covered         | Omitted    | Covered           | Covered     | Covered        |
| JavaScript | Covered   | Covered                  | Covered               | Covered              | Covered              | Covered      | Covered               | Omitted                    | Covered          | Covered         | Omitted         | Omitted    | Known gap       | Omitted              | Known gap       | Omitted    | Covered           | Covered     | Covered        |
| Python     | Covered   | Covered                  | Covered               | Covered              | Covered              | Covered      | Covered               | Omitted                    | Covered          | Covered         | Covered         | Omitted    | Covered         | Omitted              | Covered         | Omitted    | Covered           | Covered     | Covered        |
| PHP        | Covered   | Covered                  | Covered               | Covered              | Covered              | Covered      | Covered               | Omitted                    | Covered          | Covered         | Covered         | Omitted    | Known gap       | Known gap            | Known gap       | Omitted    | Covered           | Covered     | Covered        |
| Go         | Covered   | Covered                  | Omitted               | Covered              | Omitted              | Covered      | Covered               | Omitted                    | Covered          | Covered         | Covered         | Omitted    | Covered         | Omitted              | Covered         | Covered    | Covered           | Covered     | Covered        |
| Java       | Covered   | Covered                  | Covered               | Covered              | Covered              | Covered      | Covered               | Covered                    | Covered          | Covered         | Covered         | Covered    | Covered         | Known gap            | Covered         | Covered    | Covered           | Covered     | Covered        |
| C          | Covered   | Omitted                  | Omitted               | Omitted              | Omitted              | Omitted      | Omitted               | Omitted                    | Omitted          | Omitted         | Covered         | Omitted    | Omitted         | Omitted              | Omitted         | Covered    | Omitted           | Covered     | Omitted        |
| C++        | Covered   | Covered                  | Covered               | Known gap            | Known gap            | Known gap    | Covered               | Covered                    | Covered          | Covered         | Known gap       | Covered    | Covered         | Omitted              | Covered         | Covered    | Covered           | Covered     | Known gap      |
| C#         | Covered   | Covered                  | Covered               | Covered              | Covered              | Covered      | Covered               | Covered                    | Covered          | Covered         | Covered         | Covered    | Covered         | Covered              | Covered         | Covered    | Covered           | Covered     | Covered        |
| Kotlin     | Covered   | Covered                  | Covered               | Covered              | Covered              | Covered      | Covered               | Covered                    | Covered          | Covered         | Covered         | Covered    | Covered         | Covered              | Covered         | Covered    | Covered           | Covered     | Covered        |
| Ruby       | Covered   | Covered                  | Covered               | Covered              | Covered              | Covered      | Omitted               | Omitted                    | Covered          | Covered         | Omitted         | Known gap  | Known gap       | Omitted              | Known gap       | Omitted    | Covered           | Covered     | Covered        |
| Rust       | Covered   | Covered                  | Covered               | Covered              | Covered              | Covered      | Covered               | Omitted                    | Covered          | Omitted         | Covered         | Omitted    | Covered         | Omitted              | Omitted         | Omitted    | Covered           | Covered     | Covered        |
| Swift      | Covered   | Covered                  | Covered               | Covered              | Covered              | Covered      | Covered               | Covered                    | Covered          | Covered         | Covered         | Covered    | Covered         | Omitted              | Covered         | Covered    | Covered           | Covered     | Covered        |
| Zig        | Covered   | Covered                  | Covered               | Covered              | Covered              | Covered      | Covered               | Omitted                    | Omitted          | Omitted         | Covered         | Omitted    | Known gap       | Omitted              | Omitted         | Omitted    | Covered           | Known gap   | Omitted        |

## Omitted call forms

Each entry is a language/call-form pair the table above marks "Omitted", with the reason the language has no idiomatic form for it. Every pair in the matrix has exactly one of a cell or an entry here, never neither or both -- enforced by a dedicated test in `tests/call-form-matrix.report.test.ts`.

- **TypeScript / Bare field**: A field read requires an explicit receiver.
- **TypeScript / Typed loop**: The iteration binding does not take a type annotation.
- **TSX / Bare field**: A field read requires an explicit receiver.
- **TSX / Typed loop**: The iteration binding does not take a type annotation.
- **JavaScript / Overload by argument count**: JavaScript has no declared-signature overloading, so a second same-name function declaration simply replaces the first rather than adding an arity variant.
- **JavaScript / Typed parameter**: The language has no written parameter type.
- **JavaScript / Bare field**: A field read requires an explicit receiver.
- **JavaScript / Constructor property**: Constructor parameters do not declare properties.
- **JavaScript / Typed loop**: The iteration binding does not take a type annotation.
- **Python / Overload by argument count**: Python has no argument-count-based overload dispatch, so the call form cannot be expressed (a later `def` of the same name simply replaces the earlier one).
- **Python / Bare field**: A field read requires an explicit receiver.
- **Python / Constructor property**: Constructor parameters do not declare properties.
- **Python / Typed loop**: The iteration binding does not take a type annotation.
- **PHP / Overload by argument count**: PHP rejects two declarations of the same name in one namespace, so argument-count overloading is not expressible as several declarations.
- **PHP / Bare field**: A field read requires an explicit receiver.
- **PHP / Typed loop**: The iteration binding does not take a type annotation.
- **Go / This/self member call**: Go has no `this`/`self` keyword. A method's own receiver is an explicitly named, arbitrarily spelled parameter -- the exact mechanism "typed-local-receiver" already exercises -- so the two forms are not distinct in Go.
- **Go / Static/type receiver**: Go has no type-scoped static method distinct from an ordinary package-level function (covered by "qualified-call") or a value-receiver method (covered by "typed-local-receiver"); there is no third form.
- **Go / Overload by argument count**: Go rejects two function or method declarations with the same name in the same scope, so argument-count overloading is not expressible.
- **Go / Bare field**: A field read requires an explicit receiver.
- **Go / Constructor property**: Constructor parameters do not declare properties.
- **C / Qualified/namespace call**: C has no namespaces and no renaming import syntax -- `#include` never binds or renames a name.
- **C / This/self member call**: C has no methods on types. A struct function-pointer call reads the field, but its runtime callee is unknown.
- **C / Typed-local receiver**: C has no methods on types. A struct function-pointer call reads the field, but its runtime callee is unknown.
- **C / Static/type receiver**: C has no methods on types. A struct function-pointer call reads the field, but its runtime callee is unknown.
- **C / Construction**: C has no construction syntax distinct from an ordinary function call; a struct is stack-declared or zero-initialized, never "constructed" through a named form this matrix can address.
- **C / Imported/aliased name**: C has no namespaces and no renaming import syntax -- `#include` never binds or renames a name.
- **C / Overload by argument count**: C rejects two function declarations with the same name, so argument-count overloading is not expressible.
- **C / Inherited member**: C has no methods on types. A struct function-pointer call reads the field, but its runtime callee is unknown.
- **C / Super/base call**: C has no methods on types. A struct function-pointer call reads the field, but its runtime callee is unknown.
- **C / Bare field**: A field read requires an explicit receiver.
- **C / This/self field**: C has no this/self receiver.
- **C / Constructor property**: Constructor parameters do not declare properties.
- **C / Inherited field**: There is no class inheritance.
- **C / Constructed local**: C has no constructors.
- **C / Untyped shadow**: Local variables and parameters require declaration types.
- **C++ / Constructor property**: Constructor parameters do not declare properties.
- **Ruby / Imported/aliased name**: `require`/`require_relative` bind no local name, so there is no import-renaming syntax. The closest approximation, reassigning a constant to another module (`CircleArea = Shapes`), does not resolve a member call through the alias at all (confirmed: `CircleArea.area(2)` returns not_found even though `Shapes.area(2)` resolves), so it is not a reliable ordinary-code form to test.
- **Ruby / Overload by argument count**: A later `def` of the same name replaces the earlier one (the same reason as Python), so argument-count overloading is not expressible.
- **Ruby / Typed parameter**: The language has no written parameter type.
- **Ruby / Constructor property**: Constructor parameters do not declare properties.
- **Ruby / Typed loop**: The iteration binding does not take a type annotation.
- **Rust / Overload by argument count**: Rust rejects two functions, inherent methods, or trait implementations with the same name in one scope, so argument-count overloading is not expressible.
- **Rust / Super/base call**: A Rust trait has no mechanism for an overriding impl to call the trait's own default implementation of the same method; there is no super/base keyword or equivalent.
- **Rust / Bare field**: A field read requires an explicit receiver.
- **Rust / Constructor property**: Constructor parameters do not declare properties.
- **Rust / Inherited field**: There is no class inheritance.
- **Rust / Typed loop**: The iteration binding does not take a type annotation.
- **Swift / Constructor property**: Constructor parameters do not declare properties.
- **Zig / Overload by argument count**: Zig rejects two declarations with the same name in one container, so argument-count overloading is not expressible.
- **Zig / Inherited member**: Zig has no inheritance or struct-embedding promotion mechanism; a struct that merely contains a field of another struct type does not gain its methods, and there is no base-type keyword.
- **Zig / Super/base call**: Zig has no inheritance or struct-embedding promotion mechanism; a struct that merely contains a field of another struct type does not gain its methods, and there is no base-type keyword.
- **Zig / Bare field**: A field read requires an explicit receiver.
- **Zig / Constructor property**: Constructor parameters do not declare properties.
- **Zig / Inherited field**: There is no class inheritance.
- **Zig / Typed loop**: The iteration binding does not take a type annotation.
- **Zig / Untyped shadow**: Zig rejects shadowing a local binding.

## Cell counts

| Language   | Cells | Known gaps |
| ---------- | ----- | ---------- |
| TypeScript | 40    | 0          |
| TSX        | 33    | 0          |
| JavaScript | 22    | 2          |
| Python     | 40    | 0          |
| PHP        | 55    | 3          |
| Go         | 32    | 0          |
| Java       | 40    | 1          |
| C          | 5     | 0          |
| C++        | 51    | 6          |
| C#         | 181   | 0          |
| Kotlin     | 67    | 0          |
| Ruby       | 53    | 3          |
| Rust       | 36    | 0          |
| Swift      | 56    | 0          |
| Zig        | 13    | 2          |

Total: 724 cells across 15 languages, 17 known gaps.

## Moved-declaration coverage

The moved-declaration metamorphic check only runs for a cell that sets a `moved` variant. A language lists every cell that sets one, where the language's import model allows it cheaply (see each language's cell table for languages that cannot, and why).

| Language   | Cells running the moved check                                            |
| ---------- | ------------------------------------------------------------------------ |
| TypeScript | `ts/bare-call`                                                           |
| TSX        | `tsx/bare-call`                                                          |
| JavaScript | `js/bare-call`                                                           |
| Python     | `python/bare-call`                                                       |
| PHP        | `php/qualified-call`                                                     |
| Go         | `go/qualified-call`                                                      |
| Java       | `java/typed-local-receiver`                                              |
| C          | `c/header-declaration-name`                                              |
| C++        | `cpp/bare-call`, `cpp/imported-module-export`                            |
| C#         | `csharp/qualified-call`                                                  |
| Kotlin     | `kotlin/typed-local-receiver`, `kotlin/super-call-secondary-constructor` |
| Ruby       | `ruby/typed-local-receiver`                                              |
| Rust       | `rust/bare-call`                                                         |
| Swift      | `swift/typed-local-receiver`                                             |
| Zig        | `zig/qualified-call`                                                     |

15 of 15 languages run the moved-declaration check.

## Known gaps

- `js/this-field` (common-code miss): The receiver does not reach its declared member.
  Repro: class Host { repo = new Repo(); run() { this.repo.save(); } }
- `js/inherited-field` (common-code miss): The receiver does not reach its declared member.
  Repro: class Base { repo = new Repo(); } class Host extends Base { run() { this.repo.save(); } }
- `php/this-field` (common-code miss): The receiver does not reach its declared member.
  Repro: class Host { private Repo $repo; function run() { $this->repo->save(); } }
- `php/constructor-property` (common-code miss): The receiver does not reach its declared member.
  Repro: class Host { function \_\_construct(private Repo $repo) {} function run() { $this->repo->save(); } }
- `php/inherited-field` (common-code miss): The receiver does not reach its declared member.
  Repro: class Base { protected Repo $repo; } class Host extends Base { function run() { $this->repo->save(); } }
- `java/constructor-property` (common-code miss): The receiver does not reach its declared member.
  Repro: record Host(Repo repo) { void run() { this.repo.save(); } }
- `cpp/untyped-shadow` (common-code miss): References report complete coverage despite the unknown lambda parameter.
  Repro: Repo r; void run() { auto call = [](auto r) { r.save(); }; call(Other{}); }
- `cpp/namespaced-out-of-line-static-receiver` (common-code miss): Missing calls edge to a namespaced out-of-line static method
  Repro: studio::Widget::make() reaches the header declaration in goto but adds no calls edge.
- `cpp/qualified-base-initializer-explicit` (rare-form miss): An unresolved qualified base initializer makes a different namespace's callable partial
  Repro: studio::Widget(1) stays unresolved, but findReferences of decoy::Widget overstates its uncertainty.
- `cpp/trailing-member-macro-receiver` (rare-form miss): An export-macro class with a trailing member macro can lose its class body
  Repro: item.run(1) in a consumer of class API Widget with a trailing NOEXCEPT macro stays unresolved.
- `cpp/header-declared-member-owner` (common-code miss): A method that is only declared in a header has no link to its class
  Repro: Counter declares total(); the detailed graph has no member_of edge from total to Counter.
- `cpp/header-declared-override` (common-code miss): A method that is only declared in a header has no override link
  Repro: Counter::total() override has no overrides edge to Meter::total().
- `ruby/bare-field` (common-code miss): The receiver does not reach its declared member.
  Repro: class Host
  def initialize; @repo = Repo.new; end
  def run; @repo.save; end
  end
- `ruby/this-field` (common-code miss): The receiver does not reach its declared member.
  Repro: class Host
  def repo; Repo.new; end
  def run; self.repo.save; end
  end
- `ruby/inherited-field` (common-code miss): The receiver does not reach its declared member.
  Repro: class Base
  def initialize; @repo = Repo.new; end
  end
  class Host < Base
  def run; @repo.save; end
  end
- `zig/this-field` (common-code miss): The receiver does not reach its declared member.
  Repro: const Host = struct { repo: Repo, fn run(self: Host) void { self.repo.save(); } };
- `zig/member-read` (common-code miss): The receiver does not reach its declared member.
  Repro: fn run(r: Repo) i32 { return r.count; }

## Scope and safety

Situations that once went wrong in one language, asked of every language. Each cell is a small program with marked names. The harness asks `goToDefinition` at each use, `findReferences` of each declaration, the detailed call graph at each use, and a rename preview, and compares the answers with what the language says. Today's gaps are listed exactly in `tests/call-form-matrix/scenarios/gaps.ts`.

- right: every answer matches the language; a refusal is right where the source proves nothing.
- miss: a cautious answer (not found, partial or unsafe) where the language gives an answer.
- WRONG: a wrong target, a false reference or call edge, a list called complete that is not, or a rename called safe that breaks the program.
- n/a: the language has no such program (see the reasons below).
- `*`: the expected answer rests on the language rule alone; the others were compiled or run.

| Situation                                        | TypeScript | TSX     | JavaScript | Python  | PHP     | Go      | Java    | C       | C++     | C#      | Kotlin  | Ruby    | Rust    | Swift   | Zig     |
| ------------------------------------------------ | ---------- | ------- | ---------- | ------- | ------- | ------- | ------- | ------- | ------- | ------- | ------- | ------- | ------- | ------- | ------- |
| 1. New local built from the outer name           | right      | right   | right      | right   | right   | right   | WRONG   | right   | right   | right   | right\* | right   | right   | right\* | n/a     |
| 2. Loop, catch and header variables              | right      | right   | right      | right   | WRONG   | right   | right   | right   | right   | right   | right\* | miss    | right   | right\* | miss\*  |
| 3. Reassignment or redeclaration                 | right      | right   | right      | right   | WRONG   | right   | right   | right   | right   | right   | right\* | WRONG   | right   | right\* | WRONG\* |
| 4. A variable holding one of two types           | right      | right   | right      | WRONG   | WRONG   | right   | miss    | n/a     | right   | right   | right\* | right   | miss    | right\* | right\* |
| 5. One name for a type and a value               | WRONG      | WRONG   | n/a        | miss    | miss    | right   | WRONG   | right   | WRONG   | WRONG   | right\* | WRONG   | right   | WRONG\* | n/a     |
| 6. Call on a receiver of unknown type            | right      | right   | right      | right   | right   | right   | right\* | n/a     | WRONG   | right\* | right\* | right   | right\* | right\* | right\* |
| 7. Renaming an override or a required method     | miss       | miss    | right      | right   | WRONG   | miss    | miss    | n/a     | miss    | miss    | WRONG\* | WRONG   | miss    | miss\*  | right\* |
| 8. Member redeclared in another form             | miss       | miss    | right      | right   | WRONG   | miss    | miss    | n/a     | miss    | miss    | miss\*  | right   | miss    | miss\*  | n/a     |
| 9. Parameters, types and members with one name   | miss       | miss    | miss       | miss    | miss    | right   | WRONG   | miss    | WRONG   | right   | miss\*  | miss    | WRONG   | miss\*  | miss\*  |
| 10. Import a neighbouring file could satisfy     | miss       | miss    | miss       | WRONG   | WRONG   | miss    | miss    | miss    | miss    | miss    | miss\*  | WRONG   | miss    | miss\*  | miss\*  |
| 11. Re-export, alias and star import             | WRONG      | WRONG   | WRONG      | miss    | miss    | miss    | miss    | right   | WRONG   | right   | miss\*  | miss    | miss    | miss\*  | right\* |
| 12. Inner module, namespace or nested type       | WRONG      | WRONG   | right      | miss    | right   | right   | right   | miss    | miss    | miss    | miss\*  | miss    | right   | miss\*  | miss\*  |
| 13. Declarations for different builds            | right      | right   | right      | WRONG\* | WRONG   | right   | right\* | WRONG   | right   | right   | miss\*  | WRONG   | right   | right\* | right\* |
| 14. One token with two meanings                  | miss       | miss    | miss       | miss    | miss    | right   | miss    | n/a     | miss    | WRONG   | miss\*  | miss    | miss    | miss\*  | n/a     |
| 15. One name written two ways                    | WRONG      | WRONG   | WRONG      | n/a     | miss    | n/a     | miss    | n/a     | n/a     | miss    | miss\*  | n/a     | WRONG   | miss\*  | WRONG\* |
| 16. Use in text the engine does not read         | right\*    | miss    | right\*    | WRONG   | miss    | right\* | right   | WRONG   | WRONG   | right   | WRONG\* | miss    | right   | right\* | right\* |
| 17. Broken line next to a use                    | right\*    | right\* | right\*    | right\* | right\* | right\* | right\* | right\* | right\* | right\* | right\* | right\* | right\* | right\* | right\* |
| 18. Rename to a taken, reserved or captured name | right      | right   | right      | right   | WRONG   | right   | right   | right   | right   | miss    | right\* | right   | right   | right\* | WRONG\* |
| 19. Static through a value, extension or mixin   | miss       | miss    | miss       | right   | miss    | miss    | right   | n/a     | WRONG   | right   | right\* | miss    | miss    | miss\*  | n/a     |
| 20. Rename that meets a member from another type | WRONG      | WRONG   | WRONG      | right   | WRONG   | right   | right   | n/a     | WRONG   | right   | right\* | right   | right   | miss    | n/a     |
| 21. One body in several files                    | miss       | miss    | n/a        | n/a     | miss    | right   | n/a     | n/a     | miss    | right   | right\* | miss    | n/a     | right   | n/a     |
| 22. Rename to a name that no source declares     | WRONG      | WRONG   | WRONG      | right   | right   | right   | n/a     | n/a     | n/a     | right   | right\* | right   | n/a     | right   | n/a     |

### Cells by state

| Language   | right | miss | WRONG | n/a |
| ---------- | ----- | ---- | ----- | --- |
| TypeScript | 9     | 7    | 6     | 0   |
| TSX        | 8     | 8    | 6     | 0   |
| JavaScript | 12    | 4    | 4     | 2   |
| Python     | 11    | 5    | 4     | 2   |
| PHP        | 5     | 8    | 9     | 0   |
| Go         | 16    | 5    | 0     | 1   |
| Java       | 10    | 7    | 3     | 2   |
| C          | 7     | 3    | 2     | 10  |
| C++        | 7     | 6    | 7     | 2   |
| C#         | 14    | 6    | 2     | 0   |
| Kotlin     | 12    | 8    | 2     | 0   |
| Ruby       | 8     | 8    | 5     | 1   |
| Rust       | 11    | 7    | 2     | 2   |
| Swift      | 11    | 10   | 1     | 0   |
| Zig        | 7     | 4    | 3     | 8   |
| Total      | 148   | 96   | 56    | 30  |

### Why each situation matters

1. New local built from the outer name: Whether the initializer already sees the new local decides which function a call runs, and languages differ.
2. Loop, catch and header variables: A header variable that leaks into the next statement makes a rename edit unrelated code.
3. Reassignment or redeclaration: An assignment either reuses a variable or creates one, and a rename must follow only that variable.
4. A variable holding one of two types: Opening or renaming only one of the two methods changes what the program does.
5. One name for a type and a value: Renaming the type must not rewrite uses of the value, and the other way around.
6. Call on a receiver of unknown type: The call may or may not reach the project method, so a use list that leaves it out cannot be complete.
7. Renaming an override or a required method: Renaming one member of an inheritance family, or one an outside contract names, breaks the program.
8. Member redeclared in another form: A child member of another form (method, property, field) hides the base one; mixing them edits the wrong code.
9. Parameters, types and members with one name: A parameter named like its type, its member or a keyword argument is everyday code with three meanings.
10. Import a neighbouring file could satisfy: Binding a standard-library or directory import to a same-named local file invents a dependency.
11. Re-export, alias and star import: Indirect names must reach their declaration, and names a star does not bring must not.
12. Inner module, namespace or nested type: Inner names must not leak out, and outer names must stay visible where the language says so.
13. Declarations for different builds: No source fact picks one variant; renaming only one breaks the other build.
14. One token with two meanings: A shorthand, promoted or embedded name needs a split edit, or a rename changes a second thing.
15. One name written two ways: Escapes, raw identifiers and case rules must not split one symbol in two.
16. Use in text the engine does not read: A macro or script can hold a use that the list misses, and a string that names a member breaks when it is renamed.
17. Broken line next to a use: Code being edited must still navigate, without calling a list complete that leaves a use out.
18. Rename to a taken, reserved or captured name: A rename called safe that collides, is invalid or is captured by a local breaks the program.
19. Static through a value, extension or mixin: Members reached through a value or added from outside the type are common and easy to miss.
20. Rename that meets a member from another type: A type that gets members from several others takes one of each name, so a rename in one of them can change what a call on the type runs.
21. One body in several files: A bare name in one part can mean what another file declares, so a list without it makes a breaking rename look safe.
22. Rename to a name that no source declares: The language or its platform declares the name, so a search of the project finds no declaration that it clashes with.

### Wrong claims today

- `ts/type-and-value` (everyday): A `const` and a `type` with one name are merged: value uses open the type, and renaming either one is refused.
- `tsx/type-and-value` (everyday): A `const` and a `type` with one name are merged: value uses open the type, and renaming either one is refused.
- `js/implicit-name` (everyday): A function that `exports.name = () => ...` exports is opened at the arrow function, so the exported name has no uses and no rename.
- `python/two-types` (everyday): A variable that may hold either class opens only the first, and renaming either method is called safe.
- `python/unread-text` (everyday): A word in a comment inside a function opens that function.
- `php/header-bindings` (everyday): A loop variable inside a function is bound to the global of the same name, which the function cannot see.
- `php/reassignment` (everyday): With `global`, each assignment is taken for a new variable: the global's list misses uses and is called complete.
- `php/two-types` (everyday): A variable that may hold either class opens only the first, and renaming either method is called safe.
- `php/override-rename` (everyday): Renaming only an implementation of an interface method is called safe.
- `php/redeclared-member` (everyday): `$this->name` (a property) opens the method `name()`, and renaming the method rewrites the property read.
- `c/build-variants` (everyday): A call with two `#ifdef` definitions opens the first one.
- `c/unread-text` (everyday): A call in a macro body is not read, yet the list is called complete and the rename safe.
- `cpp/unknown-receiver` (everyday): A call on a template parameter is missed, yet the list is called complete and the rename safe.
- `cpp/unread-text` (everyday): A call in a macro body is not read, yet the list is called complete and the rename safe.
- `csharp/type-and-value` (everyday): In the `Color Color` form, `Color.Red` opens the property: renaming the type or the property rewrites the wrong one.
- `kotlin/override-rename` (everyday): Renaming a method with implementations in the project is refused instead of renaming the family. Renaming an `operator` function is called safe although `a + b` calls it by its name.
- `kotlin/unread-text` (everyday): A word in a comment inside a function opens that function.
- `ruby/reassignment` (everyday): A second assignment is taken for a new variable.
- `ruby/override-rename` (everyday): Renaming `each` in a class that includes `Enumerable` is called safe.
- `zig/reassignment` (everyday): Each assignment is taken for a new variable: the global's list misses uses and is called complete.
- `ts/nesting` (usual): A call inside a nested namespace opens the outer function of the same name.
- `tsx/nesting` (usual): A call inside a nested namespace opens the outer function of the same name.
- `js/gained-member` (usual): The new name of a member is not compared with what its class inherits.
- `php/build-variants` (usual): Renaming one of two conditional definitions is called safe.
- `php/gained-member` (usual): The new name of a method is not compared with the methods of another trait that the same class uses.
- `cpp/type-and-value` (usual): `struct stats s` is taken for a new declaration: the call of the function `stats` opens it, and the rename that misses that call is called safe.
- `cpp/parameter-names` (usual): `struct options o` is taken for a new declaration, and aggregate member names are not found.
- `cpp/re-export` (usual): `detail::helper()` opens the file's own `helper`, and renaming that one rewrites the qualified call.
- `cpp/static-and-mixin` (usual): A static member called through an object is missed, yet the list is called complete and the rename safe.
- `csharp/two-meanings` (usual): Renaming a local also renames the member of an anonymous object, and calls it safe.
- `ruby/build-variants` (usual): A call with two conditional definitions opens one of them, and renaming it is called safe.
- `zig/rename-target` (usual): A new name that a function inside a nested struct declares is accepted.
- `ts/re-export` (rare): A missing name on a namespace import is listed and renamed as a use of the private function of that name; renaming the exported one is refused.
- `ts/two-spellings` (rare): An escaped spelling is not the same name: it is missed, and the rename that skips it is called safe.
- `ts/gained-member` (rare): The new name of a member is not compared with what an interface that extends its type gets from another one.
- `ts/implicit-name` (rare): A new name that Node gives to the top of every CommonJS file is accepted.
- `tsx/re-export` (rare): A missing name on a namespace import is listed and renamed as a use of the private function of that name; renaming the exported one is refused.
- `tsx/two-spellings` (rare): An escaped spelling is not the same name: it is missed, and the rename that skips it is called safe.
- `tsx/gained-member` (rare): The new name of a member is not compared with what an interface that extends its type gets from another one.
- `tsx/implicit-name` (rare): A new name that Node gives to the top of every CommonJS file is accepted.
- `js/re-export` (rare): A missing name on a namespace import is listed and renamed as a use of the private function of that name; renaming the exported one is refused.
- `js/two-spellings` (rare): An escaped spelling is not the same name: it is missed, and the rename that skips it is called safe.
- `python/neighbour-import` (rare): `from app.util import` opens `util.py` although the package `util/` wins, and the rename of the package function is called safe.
- `python/build-variants` (rare): Renaming either `TYPE_CHECKING` variant is called safe while the other branch keeps the old name.
- `php/neighbour-import` (rare): An unqualified built-in call in a namespace opens a same-named function of another namespace.
- `php/rename-target` (rare): The name of a built-in function is accepted.
- `java/local-from-outer` (rare): The references of a local list the call of the method with the same name.
- `java/type-and-value` (rare): An enum constant named like a class is merged with it: renaming the class renames the constant.
- `java/parameter-names` (rare): A parameter named like its type claims the type annotation: renaming the parameter renames the type there.
- `cpp/gained-member` (rare): The new name of a member is not compared with what a class that derives from its type gets from another base.
- `ruby/type-and-value` (rare): A method named like a class (`Money()`) is merged with it: renaming either rewrites both.
- `ruby/neighbour-import` (rare): `Set` after `require "set"` opens a class in a file that nothing loads, and its rename is called safe.
- `rust/parameter-names` (rare): A parameter named like its type claims the type annotation, and the type's rename misses it.
- `rust/two-spellings` (rare): A raw identifier (`r#load`) is not the same name: it is missed and the rename called safe.
- `swift/type-and-value` (rare): An enum case named like a struct is merged with it: renaming the struct renames the case.
- `zig/two-spellings` (rare): A quoted `@"name"` spelling is not the same name: it is missed and the rename called safe.

### Misses today

- `ts/two-meanings` (everyday): Renaming a shorthand property or constructor property is refused.
- `tsx/two-meanings` (everyday): Renaming a shorthand property or constructor property is refused.
- `js/parameter-names` (everyday): A property that only the constructor assigns is not a symbol.
- `js/two-meanings` (everyday): Renaming a shorthand property is refused.
- `python/parameter-names` (everyday): A keyword argument is missed by the parameter's references, so the list is partial.
- `python/two-meanings` (everyday): A dataclass keyword argument is not a use of the field.
- `php/parameter-names` (everyday): A named argument is missed by the parameter's references, so the list is partial.
- `php/two-meanings` (everyday): A named argument to a promoted constructor parameter is not a use of the property.
- `php/static-and-mixin` (everyday): Static calls through an object and trait methods are not found.
- `php/split-body` (everyday): A call of a function that another file of the namespace declares counts as an import, and the preview refuses it because no import names the function.
- `go/override-rename` (everyday): Renaming a method with implementations in the project is refused instead of renaming the family.
- `java/two-types` (everyday): A call on an interface variable has no target.
- `java/override-rename` (everyday): Renaming a method with implementations in the project is refused instead of renaming the family.
- `java/two-meanings` (everyday): A record component's accessor call is not found.
- `c/parameter-names` (everyday): A parameter cannot be renamed.
- `cpp/override-rename` (everyday): Renaming a method with implementations in the project is refused instead of renaming the family.
- `csharp/override-rename` (everyday): Renaming a method with implementations in the project is refused instead of renaming the family.
- `kotlin/parameter-names` (everyday): Renaming a constructor property is refused.
- `kotlin/two-meanings` (everyday): `copy(name = ...)` is not a use of the property.
- `ruby/header-bindings` (everyday): A block parameter cannot be renamed.
- `ruby/parameter-names` (everyday): A keyword argument label is missed by the parameter's references, so the list is partial.
- `rust/two-types` (everyday): A call on a `dyn Trait` value has no target.
- `rust/override-rename` (everyday): Renaming a method with implementations in the project is refused instead of renaming the family.
- `rust/re-export` (everyday): `pub use` paths and calls through a glob import are not found.
- `rust/two-meanings` (everyday): Struct shorthand is not a use of the field.
- `swift/override-rename` (everyday): Renaming a method with implementations in the project is refused instead of renaming the family.
- `swift/parameter-names` (everyday): An argument label is missed by the parameter's references, so the list is partial.
- `swift/two-meanings` (everyday): The shorthand `if let name` is not split into its two meanings.
- `swift/static-and-mixin` (everyday): Extension and protocol extension methods, and `type(of:)` calls, are not found.
- `zig/header-bindings` (everyday): Payload captures (`|item|`) are not declarations.
- `zig/parameter-names` (everyday): Fields in struct literals and `self.field` are not found.
- `ts/override-rename` (usual): Renaming a method with implementations in the project is refused instead of renaming the family. A call on an inferred callback parameter has no target.
- `ts/redeclared-member` (usual): Renaming an interface property or the method that implements it is refused.
- `ts/parameter-names` (usual): Renaming a field or a type that a parameter shares its name with is refused.
- `ts/neighbour-import` (usual): A declaration that a same-named standard library import cannot reach is reported partial and unsafe to rename.
- `ts/static-and-mixin` (usual): Members from a mixin function, and static members through a value, are not found.
- `tsx/override-rename` (usual): Renaming a method with implementations in the project is refused instead of renaming the family. A call on an inferred callback parameter has no target.
- `tsx/redeclared-member` (usual): Renaming an interface property or the method that implements it is refused.
- `tsx/parameter-names` (usual): Renaming a field or a type that a parameter shares its name with is refused.
- `tsx/neighbour-import` (usual): A declaration that a same-named standard library import cannot reach is reported partial and unsafe to rename.
- `tsx/unread-text` (usual): A method of an object literal is not followed from a property access.
- `tsx/static-and-mixin` (usual): Members from a mixin function, and static members through a value, are not found.
- `js/neighbour-import` (usual): A declaration that a same-named standard library import cannot reach is reported partial and unsafe to rename.
- `js/static-and-mixin` (usual): Mixed-in methods and statics reached through `this.constructor` are not found.
- `python/re-export` (usual): Renaming a name that a package re-exports or a private name is refused.
- `python/nesting` (usual): A method inherited from a nested base class is not found.
- `php/re-export` (usual): Renaming an imported function or class is refused, and calls through them have no edge.
- `php/two-spellings` (usual): Calls that differ only in letter case are missed; the rename is refused.
- `php/unread-text` (usual): A method called on `(new Store())` directly is not found.
- `go/neighbour-import` (usual): A declaration that a same-named standard library import cannot reach is reported partial and unsafe to rename.
- `go/static-and-mixin` (usual): Method expressions (`Repo.Name(r)`) have no call edge; renaming a promoted method is refused.
- `java/neighbour-import` (usual): A declaration that a same-named standard library import cannot reach is reported partial and unsafe to rename.
- `java/re-export` (usual): Renaming a statically imported method is refused.
- `c/nesting` (usual): A member read from a returned struct is not found.
- `cpp/neighbour-import` (usual): A declaration that a same-named standard library import cannot reach is reported partial and unsafe to rename.
- `cpp/nesting` (usual): A namespace function called from a member of a class in that namespace is not found.
- `cpp/two-meanings` (usual): A structured binding cannot be renamed.
- `cpp/split-body` (usual): A bare name in one block of a namespace does not find what another file declares in it.
- `csharp/neighbour-import` (usual): A declaration that a same-named standard library import cannot reach is reported partial and unsafe to rename.
- `csharp/nesting` (usual): A static call of the outer class from a nested class is not found.
- `csharp/rename-target` (usual): A call of an outer static method from a nested class is not found, so renaming it is refused.
- `kotlin/neighbour-import` (usual): A declaration that a same-named standard library import cannot reach is reported partial and unsafe to rename.
- `kotlin/re-export` (usual): Renaming a star-imported function is refused.
- `kotlin/nesting` (usual): Renaming a base or nested class is refused.
- `kotlin/build-variants` (usual): An `expect` function is not found from common code, and renaming the family is refused.
- `ruby/re-export` (usual): Methods brought in by `include` are not found.
- `ruby/nesting` (usual): Inherited methods of lexically resolved base classes are not found.
- `ruby/two-meanings` (usual): The shorthand `{ name: }` is not a use of the local.
- `ruby/unread-text` (usual): A symbol that names the method (`send(:save)`) makes its list partial.
- `ruby/static-and-mixin` (usual): A class method through `self.class` is not found.
- `ruby/split-body` (usual): A bare call in a class that another file opened before does not find the method there.
- `rust/neighbour-import` (usual): A declaration that a same-named standard library import cannot reach is reported partial and unsafe to rename.
- `rust/static-and-mixin` (usual): `<Repo>::table()` is not found.
- `swift/re-export` (usual): A top-level call has no edge.
- `swift/nesting` (usual): Calls on a nested type from inside its outer type have no edge.
- `swift/gained-member` (usual): A method that an extension gives to the second protocol of a type is not found, and the rename of such a method is refused.
- `zig/neighbour-import` (usual): A declaration that a same-named standard library import cannot reach is reported partial and unsafe to rename.
- `zig/nesting` (usual): A nested struct's function called from outside is not found.
- `ts/split-body` (rare): A bare name in one part of a namespace does not find what another file declares in it.
- `tsx/split-body` (rare): A bare name in one part of a namespace does not find what another file declares in it.
- `python/type-and-value` (rare): Renaming an enum member named like a class is refused.
- `php/type-and-value` (rare): A module-level construction has no call edge.
- `go/redeclared-member` (rare): Renaming a method that a field hides is refused.
- `go/re-export` (rare): A type alias used through another package is not found.
- `java/redeclared-member` (rare): A field and a method with one name are both unresolved through the object.
- `java/two-spellings` (rare): A unicode-escaped spelling is not found.
- `c/neighbour-import` (rare): A quoted include of a name that two folders hold is not resolved.
- `cpp/redeclared-member` (rare): A qualified base call is not found; renaming either member is refused.
- `csharp/redeclared-member` (rare): Members hidden with `new` are not found.
- `csharp/two-spellings` (rare): The `@name` spelling is not found.
- `kotlin/redeclared-member` (rare): A property and a function with one name are both unresolved through the object.
- `kotlin/two-spellings` (rare): A backquoted spelling makes the rename refused.
- `rust/redeclared-member` (rare): Renaming a trait default method that a field shadows is refused.
- `swift/redeclared-member` (rare): A property and a method with one base name are partly unresolved.
- `swift/neighbour-import` (rare): A top-level construction has no call edge, and the hidden type's list is partial.
- `swift/two-spellings` (rare): A backquoted spelling makes the rename refused.

### Does not apply

- JavaScript 5: JavaScript has no type declarations: a class is itself the value, so one name has one declaration.
- JavaScript 21: A JavaScript class or object body stands in one place.
- Python 15: Python has no escape for a name: only Unicode compatibility characters spell one name twice, which ordinary code does not type.
- Python 21: A Python class body stands in one place, and other files name its members behind a dot.
- Go 15: Go spells each identifier one way: it has no escapes and no raw identifiers.
- Java 21: A Java class body stands in one file.
- Java 22: Java keeps such names for itself, as the keywords `this` and `super`.
- C 4: C has no methods: a call never means one of two types' methods.
- C 6: C has no methods: a call through a pointer names a declared field or variable.
- C 7: C has no methods, inheritance or interfaces.
- C 8: C has no inheritance.
- C 14: C has no shorthand or constructor property: each token declares or uses one thing.
- C 15: C names have one spelling apart from universal character names, which ordinary code does not use.
- C 19: C has no static members, extension methods or mixins.
- C 20: A C struct has the members that it lists.
- C 21: C has no body with parts; a header names what another file defines.
- C 22: C declares no name by itself but reserved ones such as `__func__`.
- C++ 15: C++ names have one spelling apart from universal character names, which ordinary code does not use.
- C++ 22: C++ keeps such names for itself, as the keyword `this` and reserved ones such as `__func__`.
- Ruby 15: Ruby names have one spelling; a symbol that names a method is text (see the unread-text row).
- Rust 21: A Rust `impl` in another file names the members of its type after `self` or `Self`.
- Rust 22: Rust keeps such names for itself, as the keywords `self` and `Self`.
- Zig 1: Zig rejects a local with the name of an outer declaration, so no program has this form.
- Zig 5: Zig types are values in one namespace: two declarations with one name in a scope do not compile.
- Zig 8: Zig has no inheritance.
- Zig 14: Zig has no field shorthand or constructor property.
- Zig 19: Zig calls only methods that take self through a value and has no mixins or extensions.
- Zig 20: A Zig type has the declarations that it lists.
- Zig 21: A Zig container stands in one file, and others name its members behind a dot.
- Zig 22: Zig declares no name by itself but the keywords and `@` functions.

### How each expected answer is known

TypeScript, TSX and JavaScript definitions were also checked with the TypeScript language service; Go with `go vet`; other compiled and run programs with their compiler or interpreter, each rename applied to a copy.

- TypeScript: compiled or type-checked 1-12, 14-15, 18-22; run 13; language rule 16-17.
- TSX: compiled or type-checked 1-12, 14-16, 18-22; run 13; language rule 17.
- JavaScript: run 1-4, 6-15, 18-20, 22; language rule 16-17.
- Python: run 1-12, 14, 16, 18-20, 22; language rule 13, 17.
- PHP: run 1-16, 18-22; language rule 17.
- Go: compiled or type-checked 1-14, 18-22; language rule 16-17.
- Java: compiled or type-checked 2, 7, 15; run 1, 3-5, 8-12, 14, 16, 18-20; language rule 6, 13, 17.
- C: compiled or type-checked 1-2, 13; run 3, 5, 9-12, 16, 18; language rule 17.
- C++: compiled or type-checked 2, 6, 13; run 1, 3-5, 7-12, 14, 16, 18-21; language rule 17.
- C#: compiled or type-checked 1-2, 7, 13; run 3-5, 8-12, 14-16, 18-22; language rule 6, 17.
- Kotlin: language rule 1-22.
- Ruby: run 1-14, 16, 18-22; language rule 17.
- Rust: compiled or type-checked 13; run 1-5, 7-12, 14-16, 18-20; language rule 6, 17.
- Swift: run 20-22; language rule 1-19.
- Zig: language rule 2-4, 6-7, 9-13, 15-18.
