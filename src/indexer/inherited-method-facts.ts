import type { LanguageSupport } from "../languages.js";
import type { SyntaxNodeLike } from "../languages/types.js";
import { anonymousOwnerForm, MEMBER_ACCESS_ROWS } from "../util/member-access-tables.js";
import { SymbolKind, type InheritedMethodOwnerFact, type SymbolDef, type WrittenBase } from "./types.js";

export type InheritedMethodSyntax = {
  owners: ReadonlySet<string>;
  /** Type bodies that can inherit a base but are not named base types. */
  unnamedBaseOwners?: Readonly<Record<string, true>>;
  methods: Readonly<Record<string, true>>;
  bodies: Readonly<Record<string, true>>;
  /** Some grammars wrap a suffix of an enum's body in a second node. */
  innerBody?: string;
  baseList?: string;
};

function writtenBase(node: SyntaxNodeLike | undefined | null): WrittenBase | undefined {
  if (!node) return undefined;
  switch (node.type) {
    case "identifier":
    case "type_identifier":
      return node.text;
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
    case "scoped_type_identifier": {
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
  for (const child of owner.namedChildren) readClause(child);
  return bases;
}

/** Reuse the declaration capture's name and its parents. No source read, parse, or tree walk is needed. */
export class InheritedMethodFactCollector {
  private owners?: Map<number, InheritedMethodOwnerFact | null>;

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
    const fact: InheritedMethodOwnerFact | null =
      name || bases ? { ...(name ? { name } : {}), ...(bases ? { bases } : {}) } : null;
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
    if (body.type === this.syntax.innerBody) owner = owner?.parent ?? null;
    if (!owner || def.range.start.index === undefined) return;
    const fact = this.owner(owner);
    if (fact) (fact.methods ??= []).push(def.range.start.index);
  }

  finish(): InheritedMethodOwnerFact[] | undefined {
    if (!this.owners) return undefined;
    let out: InheritedMethodOwnerFact[] | undefined;
    for (const fact of this.owners.values()) {
      if (!fact || (!fact.bases?.length && (!fact.name || !fact.methods?.length))) continue;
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
      const { name, bases, methods } = item as Partial<InheritedMethodOwnerFact>;
      return (
        (name === undefined || (typeof name === "string" && !!name)) &&
        (bases === undefined || (Array.isArray(bases) && bases.every(isWrittenBase))) &&
        (methods === undefined ||
          (Array.isArray(methods) &&
            methods.every((at: unknown) => typeof at === "number" && Number.isSafeInteger(at) && at >= 0)))
      );
    })
  );
}
