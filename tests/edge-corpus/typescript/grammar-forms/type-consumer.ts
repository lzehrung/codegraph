import type { Square } from "./type-barrel"; // @goto square=Square @ref square
import type { Shapes } from "./type-namespace";

export const square: Square = { side: 1 }; // @goto square=Square @ref square
export type CircleClass = typeof Shapes.Circle; // @goto circle=Circle
