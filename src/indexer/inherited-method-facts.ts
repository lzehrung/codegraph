import type { LanguageSupport } from "../languages.js";
import type { SyntaxNodeLike, SyntaxTreeLike } from "../languages/types.js";
import { anonymousOwnerForm, MEMBER_ACCESS_ROWS } from "../util/member-access-tables.js";
import { SymbolKind, type InheritedMethodOwnerFact, type SymbolDef, type WrittenBase } from "./types.js";

type DeferredArgument = { callee: SyntaxNodeLike; position: number };
export type ObjectTypeContext = SyntaxNodeLike | DeferredArgument;

export type InheritedMethodSyntax = {
  owners: ReadonlySet<string>;
  /** Type bodies that can inherit a base but are not named base types. */
  unnamedBaseOwners?: Readonly<Record<string, true>>;
  isDirectDefaultExport?: (owner: SyntaxNodeLike) => boolean;
  methods: Readonly<Record<string, true>>;
  bodies: Readonly<Record<string, true>>;
  /** Some grammars wrap a suffix of an enum's body in a second node. */
  innerBody?: string;
  /** Wrapper of the clause nodes, where they are not direct children of the declaration. */
  heritageWrapper?: string;
  baseList?: string;
  /** An object literal is its own member body. */
  objectBody?: string;
  objectType?: (object: SyntaxNodeLike) => ObjectTypeContext | undefined;
  parameterType?: (declaration: SyntaxNodeLike, position: number) => SyntaxNodeLike | undefined;
};

function writtenBase(node: SyntaxNodeLike | undefined | null): WrittenBase | undefined {
  if (!node) return undefined;
  switch (node.type) {
    case "identifier":
    case "type_identifier":
    case "property_identifier":
      return node.text;
    case "type_annotation":
    case "generic_type":
    case "delegation_specifier":
    case "constructor_invocation":
    case "explicit_delegation":
      return writtenBase(node.namedChildren[0]);
    case "user_type": {
      const segments = node.namedChildren.filter((child) => child.type === "identifier");
      const terminal = segments.at(-1)?.text;
      if (!terminal) return undefined;
      return segments.length === 1 ? terminal : [terminal, segments.map((segment) => segment.text).join(".")];
    }
    case "scoped_type_identifier":
    case "nested_type_identifier":
    case "member_expression": {
      const children = node.namedChildren;
      if (children.length !== 2) return undefined;
      const qualifier = writtenBase(children[0]);
      const terminal = writtenBase(children[1]);
      if (!qualifier || typeof terminal !== "string") return undefined;
      return [terminal, `${typeof qualifier === "string" ? qualifier : qualifier[1]}.${terminal}`];
    }
    default:
      return undefined;
  }
}

function readBases(
  owner: SyntaxNodeLike,
  languageId: string,
  syntax: InheritedMethodSyntax,
): WrittenBase[] | undefined {
  const field = anonymousOwnerForm(languageId, owner.type)?.baseField;
  if (field) {
    const base = writtenBase(owner.childForFieldName(field));
    return base ? [base] : undefined;
  }
  const clauses = MEMBER_ACCESS_ROWS[languageId]?.receiverAncestry?.clauses;
  if (!clauses) return undefined;
  let bases: WrittenBase[] | undefined;
  const append = (node: SyntaxNodeLike): void => {
    const name = writtenBase(node);
    if (name) (bases ??= []).push(name);
  };
  const readClause = (node: SyntaxNodeLike): void => {
    const clause = clauses.find((candidate) => candidate.nodeType === node.type);
    if (!clause) return;
    if (clause.field) {
      const value = node.childForFieldName(clause.field);
      if (value) append(value);
      return;
    }
    for (const child of node.namedChildren) {
      if (child.type === syntax.baseList) {
        for (const type of child.namedChildren) append(type);
      } else {
        append(child);
      }
    }
  };
  for (const child of owner.namedChildren) {
    if (child.type === syntax.heritageWrapper) {
      for (const clause of child.namedChildren) readClause(clause);
    } else {
      readClause(child);
    }
  }
  return bases;
}

/** Reuse the declaration capture's name and its parents. No source read, parse, or tree walk is needed. */
export class InheritedMethodFactCollector {
  private owners?: Map<number, InheritedMethodOwnerFact | null>;
  private deferredArguments?: Map<InheritedMethodOwnerFact, DeferredArgument>;

  constructor(
    private readonly syntax: InheritedMethodSyntax,
    private readonly support: LanguageSupport,
  ) {}

  private owner(node: SyntaxNodeLike): InheritedMethodOwnerFact | null {
    const owners = (this.owners ??= new Map());
    const cached = owners.get(node.startIndex);
    if (cached !== undefined) return cached;
    const name = this.syntax.owners.has(node.type) ? node.childForFieldName("name")?.text : undefined;
    const form = anonymousOwnerForm(this.support.id, node.type);
    const hasBaseClause = name || form || this.syntax.unnamedBaseOwners?.[node.type];
    const bases = hasBaseClause ? readBases(node, this.support.id, this.syntax) : undefined;
    const annotation = node.type === this.syntax.objectBody ? this.syntax.objectType?.(node) : undefined;
    const annotationBase = annotation && !("callee" in annotation) ? writtenBase(annotation) : undefined;
    const writtenBases = bases ?? (annotationBase ? [annotationBase] : undefined);
    const fact: InheritedMethodOwnerFact | null =
      name || writtenBases || (annotation && "callee" in annotation)
        ? { ...(name ? { name } : {}), ...(writtenBases ? { bases: writtenBases } : {}) }
        : null;
    if (fact && name && this.syntax.isDirectDefaultExport?.(node)) fact.defaultExport = true;
    if (fact && annotation && "callee" in annotation) (this.deferredArguments ??= new Map()).set(fact, annotation);
    owners.set(node.startIndex, fact);
    return fact;
  }

  anonymous(node: SyntaxNodeLike): void {
    this.owner(node);
  }

  definition(name: SyntaxNodeLike, def: SymbolDef): void {
    const declaration = name.parent;
    if (!declaration) return;
    if (def.kind !== SymbolKind.Function) {
      if (this.syntax.owners.has(declaration.type) && declaration.childForFieldName("name")?.id === name.id) {
        this.owner(declaration);
      }
      return;
    }
    if (!this.syntax.methods[declaration.type]) return;
    const body = declaration.parent;
    if (!body || !this.syntax.bodies[body.type]) return;
    let owner = body.parent;
    if (body.type === this.syntax.objectBody) owner = body;
    if (body.type === this.syntax.innerBody) owner = owner?.parent ?? null;
    if (!owner || def.range.start.index === undefined) return;
    const fact = this.owner(owner);
    if (fact) (fact.methods ??= []).push(def.range.start.index);
  }

  objectMethod(node: SyntaxNodeLike): void {
    const object = node.parent;
    if (!object || object.type !== this.syntax.objectBody) return;
    const value = node.childForFieldName("value");
    const callable =
      value?.type === "arrow_function" || value?.type === "function_expression" || value?.type === "generator_function";
    if (!callable) return;
    const key = node.childForFieldName("key");
    if (key?.type !== "property_identifier") return;
    const fact = this.owner(object);
    if (fact) (fact.objectMethods ??= []).push(key.text);
  }

  finish(locals: readonly SymbolDef[], tree: SyntaxTreeLike | null): InheritedMethodOwnerFact[] | undefined {
    if (!this.owners) return undefined;
    if (tree && this.deferredArguments) {
      for (const [fact, argument] of this.deferredArguments) {
        const name = this.support.normalizeIdentifier(argument.callee.text);
        let definition: SymbolDef | undefined;
        for (const local of locals) {
          if (this.support.normalizeIdentifier(local.localName) !== name) continue;
          // Without a unique local spelling, no declaration owns this argument from the file's facts alone.
          if (definition) {
            definition = undefined;
            break;
          }
          definition = local;
        }
        const at = definition?.range.start.index;
        const declaration = at === undefined ? undefined : tree.rootNode.descendantForIndex(at, at).parent;
        if (declaration?.type !== "function_declaration") continue;
        const scope = declaration.parent?.type === "export_statement" ? declaration.parent.parent : declaration.parent;
        if (!scope || argument.callee.startIndex < scope.startIndex || argument.callee.endIndex > scope.endIndex)
          continue;
        const base = writtenBase(this.syntax.parameterType?.(declaration, argument.position));
        if (base) fact.bases = [base];
      }
    }
    let out: InheritedMethodOwnerFact[] | undefined;
    for (const fact of this.owners.values()) {
      if (!fact || (!fact.defaultExport && !fact.bases?.length && (!fact.name || !fact.methods?.length))) continue;
      (out ??= []).push(fact);
    }
    return out;
  }
}

function isWrittenBase(value: unknown): value is WrittenBase {
  return (
    (typeof value === "string" && !!value) ||
    (Array.isArray(value) && value.length === 2 && value.every((part: unknown) => typeof part === "string" && !!part))
  );
}

export function isOptionalInheritedMethodFacts(value: unknown): value is InheritedMethodOwnerFact[] | undefined {
  if (value === undefined) return true;
  return (
    Array.isArray(value) &&
    value.every((item: unknown) => {
      if (!item || typeof item !== "object") return false;
      const { name, defaultExport, bases, methods, objectMethods } = item as Partial<InheritedMethodOwnerFact>;
      return (
        (name === undefined || (typeof name === "string" && !!name)) &&
        (defaultExport === undefined || typeof defaultExport === "boolean") &&
        (bases === undefined || (Array.isArray(bases) && bases.every(isWrittenBase))) &&
        (methods === undefined ||
          (Array.isArray(methods) &&
            methods.every((at: unknown) => typeof at === "number" && Number.isSafeInteger(at) && at >= 0))) &&
        (objectMethods === undefined ||
          (Array.isArray(objectMethods) &&
            objectMethods.every((method: unknown) => typeof method === "string" && !!method)))
      );
    })
  );
}
