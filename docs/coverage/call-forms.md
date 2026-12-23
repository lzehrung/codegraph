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
| Python     | Covered   | Covered                  | Covered               | Covered              | Covered              | Covered      | Covered               | Omitted                    | Covered          | Covered         | Covered         | Omitted    | Known gap       | Omitted              | Known gap       | Omitted    | Covered           | Covered     | Covered        |
| PHP        | Covered   | Covered                  | Covered               | Covered              | Covered              | Covered      | Covered               | Omitted                    | Covered          | Covered         | Covered         | Omitted    | Known gap       | Known gap            | Known gap       | Omitted    | Covered           | Covered     | Covered        |
| Go         | Covered   | Covered                  | Omitted               | Covered              | Omitted              | Covered      | Covered               | Omitted                    | Covered          | Covered         | Covered         | Omitted    | Known gap       | Omitted              | Known gap       | Omitted    | Covered           | Covered     | Covered        |
| Java       | Covered   | Covered                  | Covered               | Covered              | Covered              | Covered      | Covered               | Covered                    | Covered          | Covered         | Covered         | Covered    | Covered         | Known gap            | Covered         | Covered    | Covered           | Covered     | Covered        |
| C          | Covered   | Omitted                  | Omitted               | Omitted              | Omitted              | Omitted      | Omitted               | Omitted                    | Omitted          | Omitted         | Known gap       | Omitted    | Omitted         | Omitted              | Omitted         | Known gap  | Omitted           | Known gap   | Omitted        |
| C++        | Covered   | Covered                  | Covered               | Covered              | Covered              | Covered      | Covered               | Covered                    | Covered          | Covered         | Covered         | Known gap  | Known gap       | Omitted              | Known gap       | Known gap  | Covered           | Covered     | Known gap      |
| C#         | Covered   | Covered                  | Covered               | Covered              | Covered              | Covered      | Covered               | Covered                    | Covered          | Covered         | Covered         | Covered    | Covered         | Covered              | Covered         | Covered    | Covered           | Covered     | Covered        |
| Kotlin     | Covered   | Covered                  | Covered               | Covered              | Covered              | Covered      | Covered               | Covered                    | Covered          | Covered         | Covered         | Covered    | Covered         | Covered              | Covered         | Covered    | Covered           | Covered     | Covered        |
| Ruby       | Covered   | Covered                  | Covered               | Covered              | Covered              | Covered      | Omitted               | Omitted                    | Covered          | Covered         | Omitted         | Known gap  | Known gap       | Omitted              | Known gap       | Omitted    | Covered           | Covered     | Covered        |
| Rust       | Covered   | Covered                  | Covered               | Covered              | Covered              | Covered      | Covered               | Omitted                    | Covered          | Omitted         | Covered         | Omitted    | Known gap       | Omitted              | Omitted         | Omitted    | Covered           | Known gap   | Covered        |
| Swift      | Covered   | Covered                  | Covered               | Covered              | Covered              | Covered      | Covered               | Covered                    | Covered          | Covered         | Covered         | Covered    | Known gap       | Omitted              | Known gap       | Known gap  | Covered           | Covered     | Covered        |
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
- **Go / Typed loop**: The iteration binding does not take a type annotation.
- **C / Qualified/namespace call**: C has no namespaces and no renaming import syntax -- `#include` never binds or renames a name.
- **C / This/self member call**: C has no receiver-based member dispatch. `docs/language-parity.md` names C as the one language excluded from `receiverAwareLanguages`: "C has no methods on types, so a struct function-pointer call emits no receiver edge."
- **C / Typed-local receiver**: C has no receiver-based member dispatch. `docs/language-parity.md` names C as the one language excluded from `receiverAwareLanguages`: "C has no methods on types, so a struct function-pointer call emits no receiver edge."
- **C / Static/type receiver**: C has no receiver-based member dispatch. `docs/language-parity.md` names C as the one language excluded from `receiverAwareLanguages`: "C has no methods on types, so a struct function-pointer call emits no receiver edge."
- **C / Construction**: C has no construction syntax distinct from an ordinary function call; a struct is stack-declared or zero-initialized, never "constructed" through a named form this matrix can address.
- **C / Imported/aliased name**: C has no namespaces and no renaming import syntax -- `#include` never binds or renames a name.
- **C / Overload by argument count**: C rejects two function declarations with the same name, so argument-count overloading is not expressible.
- **C / Inherited member**: C has no receiver-based member dispatch. `docs/language-parity.md` names C as the one language excluded from `receiverAwareLanguages`: "C has no methods on types, so a struct function-pointer call emits no receiver edge."
- **C / Super/base call**: C has no receiver-based member dispatch. `docs/language-parity.md` names C as the one language excluded from `receiverAwareLanguages`: "C has no methods on types, so a struct function-pointer call emits no receiver edge."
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
| TypeScript | 38    | 0          |
| TSX        | 31    | 0          |
| JavaScript | 21    | 2          |
| Python     | 36    | 2          |
| PHP        | 55    | 3          |
| Go         | 24    | 2          |
| Java       | 39    | 1          |
| C          | 5     | 3          |
| C++        | 29    | 5          |
| C#         | 179   | 0          |
| Kotlin     | 64    | 0          |
| Ruby       | 51    | 3          |
| Rust       | 25    | 2          |
| Swift      | 55    | 3          |
| Zig        | 12    | 2          |

Total: 664 cells across 15 languages, 28 known gaps.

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
- `python/this-field` (common-code miss): The receiver does not reach its declared member.
  Repro: class Host:
  repo: Repo
  def run(self): self.repo.save()
- `python/inherited-field` (common-code miss): The receiver does not reach its declared member.
  Repro: class Base:
  repo: Repo
  class Host(Base):
  def run(self): self.repo.save()
- `php/this-field` (common-code miss): The receiver does not reach its declared member.
  Repro: class Host { private Repo $repo; function run() { $this->repo->save(); } }
- `php/constructor-property` (common-code miss): The receiver does not reach its declared member.
  Repro: class Host { function \_\_construct(private Repo $repo) {} function run() { $this->repo->save(); } }
- `php/inherited-field` (common-code miss): The receiver does not reach its declared member.
  Repro: class Base { protected Repo $repo; } class Host extends Base { function run() { $this->repo->save(); } }
- `go/this-field` (common-code miss): The receiver does not reach its declared member.
  Repro: type Host struct { repo Repo }
  func (h Host) run() { h.repo.save() }
- `go/inherited-field` (common-code miss): The receiver does not reach its declared member.
  Repro: type Base struct { repo Repo }
  type Host struct { Base }
  func (h Host) run() { h.repo.save() }
- `java/constructor-property` (common-code miss): The receiver does not reach its declared member.
  Repro: record Host(Repo repo) { void run() { this.repo.save(); } }
- `c/typed-parameter` (common-code miss): The receiver does not reach its declared member.
  Repro: void run(struct Repo \*r) { r->save(); }
- `c/typed-loop` (common-code miss): The receiver does not reach its declared member.
  Repro: void run(struct Repo *items) { for (struct Repo *r = items; r; ++r) r->save(); }
- `c/member-read` (confident wrong answer): The pointer read goes to the same-named field of the other struct.
  Repro: int run(struct Repo \*r) { return r->count; }
- `cpp/bare-field` (common-code miss): The receiver does not reach its declared member.
  Repro: struct Host { Repo repo; void run() { repo.save(); } };
- `cpp/this-field` (common-code miss): The receiver does not reach its declared member.
  Repro: struct Host { Repo repo; void run() { this->repo.save(); } };
- `cpp/inherited-field` (common-code miss): The receiver does not reach its declared member.
  Repro: struct Base { Repo repo; }; struct Host : Base { void run() { repo.save(); } };
- `cpp/typed-loop` (common-code miss): The receiver does not reach its declared member.
  Repro: void run(Repo (&items)[2]) { for (Repo& r : items) r.save(); }
- `cpp/untyped-shadow` (common-code miss): References report complete coverage despite the unknown lambda parameter.
  Repro: Repo r; void run() { auto call = [](auto r) { r.save(); }; call(Other{}); }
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
- `rust/this-field` (common-code miss): The receiver does not reach its declared member.
  Repro: struct Host { repo: Repo }
  impl Host { fn run(&self) { self.repo.save(); } }
- `rust/member-read` (common-code miss): The receiver does not reach its declared member.
  Repro: fn run(r: &Repo) -> i32 { r.count }
- `swift/this-field` (common-code miss): The receiver does not reach its declared member.
  Repro: class Host { var repo: Repo = Repo(); func run() { self.repo.save() } }
- `swift/inherited-field` (common-code miss): The receiver does not reach its declared member.
  Repro: class Base { var repo: Repo = Repo() }
  class Host: Base { func run() { repo.save() } }
- `swift/typed-loop` (common-code miss): The receiver does not reach its declared member.
  Repro: func run(\_ items: [Repo]) { for r: Repo in items { r.save() } }
- `zig/this-field` (common-code miss): The receiver does not reach its declared member.
  Repro: const Host = struct { repo: Repo, fn run(self: Host) void { self.repo.save(); } };
- `zig/member-read` (common-code miss): The receiver does not reach its declared member.
  Repro: fn run(r: Repo) i32 { return r.count; }
