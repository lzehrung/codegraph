import { serve as base } from "./lib";

// `serve` in the import opens this local `serve`.
export const serve = () => base();
