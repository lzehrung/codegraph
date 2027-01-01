import path from "node:path";
import { getForwardNeighbors, graphAdjacencyFor } from "../../graphs/adjacency.js";
import { zigImportExpression } from "../../languages/definitions/zig.js";
import { unquote } from "../../util/ast.js";
import { fileIdentityKey } from "../../util/paths.js";
import type { GraphHooks } from "./types.js";

const zigLiteralNamespace: NonNullable<GraphHooks["literalNamespace"]> = (index, file, object) => {
  const arg = zigImportExpression(object)
    ?.namedChildren.find((child) => child.type === "arguments")
    ?.namedChildren.find((child) => child.type !== "comment");
  if (arg?.type !== "string") return undefined;
  const specifier = unquote(arg.text);
  if (!specifier.endsWith(".zig")) return undefined;
  const target = fileIdentityKey(path.resolve(path.dirname(file), specifier));
  const adjacency = index.graphAdjacency ?? graphAdjacencyFor(index.graph);
  return getForwardNeighbors(adjacency, file).find((candidate) => fileIdentityKey(candidate) === target);
};

export const zigGraphHooks: GraphHooks = {
  literalNamespace: zigLiteralNamespace,
  memberOwnerSyntax: "assigned-struct",
  qualifiedTypeChains: true,
  membersNeedReceiver: true,
};
