import { i, sum } from "./loops"; // @goto top=i

export const total = i + sum([i]); // @ref top @rename top safe
