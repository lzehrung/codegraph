import type { AliasedLine, ChildLine, OtherLine } from "./line";

export function readLine(line: ChildLine, other: OtherLine, alias: AliasedLine) {
  const display = line.itemKey; // @ref itemKey @goto itemKey
  const decoy = other.itemKey; // @not-ref itemKey
  const label = line.mergedLabel; // @goto mergedLabel
  const aliasLabel = alias.aliasKey; // @goto aliasKey
  return <span>{[display, decoy, label, aliasLabel]}</span>;
}

export function destructure(line: ChildLine) {
  const { itemKey } = line; // @not-ref itemKey
  return { itemKey }; // @not-ref itemKey
}
