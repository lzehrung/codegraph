import { engineChoice } from "../../engine/choice.js";
import { registerLanguage } from "../registry.js";
import { htmlStubLanguage } from "./html-stub.js";

/** Ruby files that are known by their whole names. */
export const RUBY_FILE_NAMES = ["Rakefile", "Gemfile", "Guardfile", "Capfile"] as const;

export const RUBY_TEMPLATE_EXTENSIONS = [".erb", ".haml", ".slim", ".jbuilder", ".builder"];

/** Templates that hold Ruby. Every word of them can name something of the program, also an `@name` of a controller. */
export const RUBY_TEMPLATE_DEF = {
  ...htmlStubLanguage("ruby-template", RUBY_TEMPLATE_EXTENSIONS),
  unreadScriptFamily: "ruby",
  unreadScriptSharesNames: true as const,
  bloomProbeName: (name: string): string => name.replace(/^[@$]+|[?!=]$/g, ""),
};

// Only the Rust rules make a list partial for a file that they cannot read.
if (engineChoice().trials.has("ruby")) registerLanguage(RUBY_TEMPLATE_DEF);
