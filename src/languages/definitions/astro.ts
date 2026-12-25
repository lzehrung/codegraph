import { registerLanguage } from "../registry.js";
import { htmlStubLanguage } from "./html-stub.js";

export const ASTRO_DEF = { ...htmlStubLanguage("astro", [".astro"]), unreadScriptFamily: "js" };

registerLanguage(ASTRO_DEF);
