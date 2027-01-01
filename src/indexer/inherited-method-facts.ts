import { type InheritedMethodOwnerFact } from "./types.js";

export function isOptionalInheritedMethodFacts(value: unknown): value is InheritedMethodOwnerFact[] | undefined {
  if (value === undefined) return true;
  return (
    Array.isArray(value) &&
    value.every((item: unknown) => {
      if (!item || typeof item !== "object") return false;
      const { name } = item as Partial<InheritedMethodOwnerFact>;
      return name === undefined || (typeof name === "string" && !!name);
    })
  );
}
