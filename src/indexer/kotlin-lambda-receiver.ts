/**
 * Kotlin implicit receivers other than the enclosing type. A lambda passed where a function type with a receiver is
 * expected (`Builder.() -> Unit`, `x.apply { }`, `with(x) { }`) binds a bare call to a member of that receiver before
 * any member of the enclosing type, so `build { emit() }` calls `Builder.emit` even when the enclosing class declares an
 * `emit`. The body and parameter defaults of an extension function, and the accessors of an extension property, run
 * with the declared receiver as `this` the same way: `fun Builder.configure() { emit() }`. Receivers nest innermost
 * first. A receiver that lacks the name, or whose member the call cannot reach, hands the lookup to the next one, and
 * finally to the enclosing type.
 *
 * A project receiver type answers with its accessible members, then with the extensions in scope on it, searched scope
 * by scope (an enclosing class or local scope, an explicit or alias import, the package, a star import): within one
 * scope the extension declared on the most specific receiver type wins.
 *
 * What proves a lambda's receiver, from declarations and syntax, never from inferred expression types:
 * - a callee declared in the project names its parameter's type: a function type with a receiver (through a type alias)
 *   gives that receiver type, any other type gives none; when go-to-definition cannot name one callee (overloads,
 *   `expect`/`actual`, an extension on an implicit receiver), the project declarations of that name that could take the
 *   call decide together, and disagreeing declarations prove nothing;
 * - a callee the project does not declare is a function from the standard library or kotlinx.coroutines when its name
 *   says so: `apply`, `run` and `runCatching` called on a receiver expression, and `with(x)`, run the lambda on the type
 *   of that expression, `launch`, `buildList`, `sequence` and the other builders give a known external receiver whose
 *   names are listed, while `let`, `also`, `forEach`, `map`, SAM constructors such as `Runnable { }` and the other
 *   plain-lambda functions have no receiver;
 * - any other trailing lambda may have a receiver whose members the index does not hold, so a bare call inside it is
 *   unproven. A lambda in parentheses or by name of an unknown callee is read as an ordinary function argument.
 *
 * A receiver whose type is outside the project, or a project type with a supertype outside it that no table knows,
 * cannot rule a name out. An exact declared external type can still bind a unique project extension, assuming no
 * unseen member shadows it. A nullable receiver reaches only extensions declared for a nullable receiver.
 */
import type { SyntaxNodeLike } from "../languages/types.js";
import type { ParsedFileContext } from "./parse-context.js";
import type { ScopeIndex } from "./scope.js";
import { type ModuleIndex, type SymbolDef } from "./types.js";

/** What a lambda literal's implicit receiver is. */
export type LambdaReceiver =
  | { kind: "none" }
  /** An instance of a project class or interface, whose members can be searched. */
  | { kind: "type"; def: SymbolDef; nullable: boolean }
  /** A well-known type outside the project, with the names a bare call may bind to through it. */
  | { kind: "external"; fqn: string; names: ReadonlySet<string> }
  /** A receiver may exist, and its members are not in the index; declared type evidence can still match an extension. */
  | { kind: "unproven"; evidence?: { node: SyntaxNodeLike; site: Site }; unknownCallee?: true };

/** The receivers of the lambdas of one file, by the start index of each lambda. */
export type LambdaReceiverCache = Map<number, Promise<LambdaReceiver>>;

/** A file whose names a lookup reads. */
type Site = { mod: ModuleIndex; parsed: ParsedFileContext; scopeIndex: ScopeIndex };
