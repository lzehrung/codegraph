import { registerLanguage } from "../registry.js";
import { htmlStubLanguage } from "./html-stub.js";

const NAME = "[\\p{L}_][\\p{L}\\p{N}_]*";
const ATTRIBUTE_PATTERN = new RegExp(`\\[\\s*(${NAME})`, "gu");
const EXTENSION_PATTERN = new RegExp(`\\{\\s*(?:${NAME}:)?(${NAME})`, "gu");

/** Razor pages and XAML. Every word of them can name something of the C# project. */
export const DOTNET_MARKUP_DEF = {
  ...htmlStubLanguage("dotnet-markup", [".razor", ".cshtml", ".xaml", ".axaml"]),
  unreadScriptFamily: "csharp",
  unreadScriptSharesNames: true as const,
  // `[Authorize]` names `AuthorizeAttribute`, and `{local:Text}` names `TextExtension`.
  bloomSourceTokens: (source: string, add: (token: string) => void): void => {
    for (const [, name] of source.matchAll(ATTRIBUTE_PATTERN)) add(`${name}Attribute`);
    for (const [, name] of source.matchAll(EXTENSION_PATTERN)) add(`${name}Extension`);
  },
};

registerLanguage(DOTNET_MARKUP_DEF);
