import os from "node:os";

// Explicit placeholders, not general-purpose system directories (such as /tmp).
const DOC_PATH = /^\/(?:example|checkouts|corpora)(?:\/|$)/u;
const ABSOLUTE_PATH =
  /(?<![\p{L}\p{N}_.</\\-])(?:[a-z]:[/\\]+|[/\\]{2,}[?.][/\\]+|[/\\]+(?=[\p{L}\p{N}._~$@%+'"=-]|$))[^\s"'`<>()[\]{}|,;!?=]*/giu;
const NETWORK_URL = /\b(?!file:)[a-z][a-z0-9.+-]+:\/\/[^\s"'`<>(){}|?#\\]+/giu;
// A bare /directory/ or /directory/i can be a filesystem path. Only exempt patterns with
// regex syntax or a JavaScript declaration that assigns the literal.
const REGEX_LITERAL =
  /(^|[\s=(,`])\/(?![/*])((?:\\[^\r\n]|\[(?:\\[^\r\n]|[^\]\\\r\n])*\]|[^/\\[\r\n])+)\/[dgimsuvy]*(?=$|[\s`;,.)\]}])/gmu;
const REGEX_SYNTAX = /[\\^$()[\]+*?{|]/u;
const EMAIL = /[\p{L}\p{N}._%+!-]+@[a-z0-9.-]+\.[a-z]{2,}\b/iu;
const TOKEN = /\b(?:(?:ghp_|github_pat_|npm_|sk-)[a-z0-9_-]+|AKIA[a-z0-9]{16}|Bearer[ \t]+[a-z0-9._~+/=-]+)/iu;

// Account names that every hosted CI machine or container shares; they are ordinary words in documentation.
const SHARED_ACCOUNTS = new Set(["runner", "root"]);

function escaped(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function identityPattern(values) {
  const identities = [...new Set(values.filter(Boolean))];
  if (!identities.length) return undefined;
  return new RegExp(`(?<![\\p{L}\\p{N}_])(?:${identities.map(escaped).join("|")})(?![\\p{L}\\p{N}_])`, "iu");
}

function hasAbsolutePath(text) {
  const paths = text.replace(NETWORK_URL, " ").replace(REGEX_LITERAL, (literal, before, pattern, offset, input) => {
    const declaration = /\b(?:const|let|var)\s+[\w$]+\s*=\s*$/u.test(input.slice(0, offset + before.length));
    return declaration || REGEX_SYNTAX.test(pattern) ? `${before} ` : literal;
  });
  for (const match of paths.matchAll(ABSOLUTE_PATH)) {
    const [value] = match;
    const scratch =
      value.startsWith("/") && !value.startsWith("//") && paths.slice(match.index - 5, match.index) === "<tmp>";
    if ((!DOC_PATH.test(value) && !scratch) || value.split(/[/\\]+/u).includes("..")) return true;
  }
  return false;
}

function normalizeHome(value) {
  return value.replace(/[/\\]+/gu, "/").toLowerCase();
}

export function createExamplePrivacyGuard({
  username = os.userInfo().username,
  hostname = os.hostname(),
  homeDirectories = [os.homedir(), os.userInfo().homedir],
  env = process.env,
} = {}) {
  const user = identityPattern(SHARED_ACCOUNTS.has(username) ? [] : [username]);
  const host = identityPattern([hostname, hostname.split(".")[0]]);
  const homes = homeDirectories.filter(Boolean).map(normalizeHome);
  const inherited = new Set();
  for (const [name, value] of Object.entries(env)) {
    if (!value || value.length < 8) continue;
    // These named NODE_ENV modes are public runtime labels, not machine-specific values.
    if (name === "NODE_ENV" && (value === "development" || value === "production")) continue;
    inherited.add(value);
    inherited.add(JSON.stringify(value).slice(1, -1));
    if (value.includes("\r")) inherited.add(value.replace(/\r\n?/gu, "\n"));
  }
  const values = [...inherited];
  return (id, text) => {
    const normalized = homes.length ? normalizeHome(text) : "";
    let kind;
    if (user?.test(text)) kind = "OS username";
    else if (host?.test(text)) kind = "hostname";
    else if (homes.some((home) => normalized.includes(home))) kind = "home directory";
    else if (values.some((value) => text.includes(value))) kind = "inherited environment value";
    else if (EMAIL.test(text)) kind = "email address";
    else if (TOKEN.test(text)) kind = "token";
    else if (hasAbsolutePath(text)) kind = "absolute path";
    if (kind) throw new Error(`example:${id}: private output (${kind}).`);
  };
}
