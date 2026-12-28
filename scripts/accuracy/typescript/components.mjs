// What the compiler reads of a Vue or Svelte component: its scripts at their places, with blanks around them. The judge
// takes a component apart by itself, so a mistake of the engine there shows as a different answer.
const COMPONENT = /\.(?:vue|svelte)$/i;
const SCRIPT = /(<script\b[^>]*>)([\s\S]*?)<\/script>/gi;

const blank = (text) => text.replace(/[^\r\n]/g, " ");

/**
 * The name and the text under which the compiler finds a file. `import "./Card.vue"` leads it to `Card.vue.ts` by itself.
 * A component without a default export is one: whoever imports it gets the file as a whole. That export stands behind the
 * end of the file, at `wholeAt`.
 */
export function compiled(file, source) {
  if (!COMPONENT.test(file)) return { name: file, text: source };
  let text = "";
  let end = 0;
  let extension = "js";
  for (const { 0: all, 1: tag, 2: script, index } of source.matchAll(SCRIPT)) {
    const start = index + tag.length;
    text += blank(source.slice(end, start)) + script;
    end = start + script.length;
    extension = /\blang=["']?(tsx?)\b/.exec(tag)?.[1] ?? extension;
    if (index + all.length < end) throw new Error(`A script of ${file} ends before it starts.`);
  }
  text += blank(source.slice(end));
  const isWhole = !/\bexport\s+default\b|\bas\s+default\b/.test(text);
  const whole = extension === "js" ? "\nexport default /** @type {any} */ (0);\n" : "\nexport default 0 as any;\n";
  return {
    name: `${file}.${extension}`,
    text: isWhole ? text + whole : text,
    wholeAt: isWhole ? text.length : undefined,
  };
}
