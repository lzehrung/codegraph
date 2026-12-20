import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { isPlainRecord } from "../guards.js";
import { PYTHON_IDENTIFIER_SOURCE } from "../identifiers.js";
import { stripBom } from "../paths.js";
import { normalizePythonIdentifier } from "../python-targets.js";

export const PYTHON_MANIFEST = "pyproject.toml";
export const PYTHON_LEGACY_SETUP = ["setup.py", "setup.cfg"] as const;

/** The one manifest whose contents can establish a source layout, without following a linked config. */
export function readPythonRootManifest(root: string): { digest: string; size: number; source?: string } | undefined {
  const file = path.join(root, PYTHON_MANIFEST);
  try {
    if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) return undefined;
    const bytes = readFileSync(file);
    // No attempt to infer what a legacy setup script executes or how two setup sources interact.
    const hasLegacySetup = PYTHON_LEGACY_SETUP.some((name) =>
      lstatSync(path.join(root, name), { throwIfNoEntry: false }),
    );
    const hash = createHash("sha256").update(bytes).digest("hex");
    return hasLegacySetup
      ? { digest: `${hash}:legacy`, size: bytes.length }
      : { digest: hash, size: bytes.length, source: stripBom(bytes.toString("utf8")) };
  } catch {
    return undefined;
  }
}

// CPython's sys.stdlib_module_names (platform-independent), including names in older supported releases.
// An installed project cannot establish precedence over the standard library by its packaging config alone.
const STDLIB = new Set(
  `__future__ _abc _aix_support _android_support _apple_support _ast _asyncio _bisect _blake2
   _bz2 _codecs _codecs_cn _codecs_hk _codecs_iso2022 _codecs_jp _codecs_kr _codecs_tw
   _collections _collections_abc _colorize _compat_pickle _compression _contextvars _csv _ctypes
   _curses _curses_panel _datetime _dbm _decimal _elementtree _frozen_importlib
   _frozen_importlib_external _functools _gdbm _hashlib _heapq _imp _interpchannels
   _interpqueues _interpreters _io _ios_support _json _locale _lsprof _lzma _markupbase _md5
   _multibytecodec _multiprocessing _opcode _opcode_metadata _operator _osx_support _overlapped
   _pickle _posixshmem _posixsubprocess _py_abc _pydatetime _pydecimal _pyio _pylong _pyrepl
   _queue _random _scproxy _sha1 _sha2 _sha3 _signal _sitebuiltins _socket _sqlite3 _sre _ssl
   _stat _statistics _string _strptime _struct _suggestions _symtable _sysconfig _thread
   _threading_local _tkinter _tokenize _tracemalloc _typing _uuid _warnings _weakref _weakrefset
   _winapi _wmi _zoneinfo abc aifc annotationlib antigravity argparse array ast asynchat asyncio
   asyncore atexit audioop base64 bdb binascii bisect builtins bz2 cProfile calendar cgi cgitb
   chunk cmath cmd code codecs codeop collections colorsys compileall compression concurrent
   configparser contextlib contextvars copy copyreg crypt csv ctypes curses dataclasses datetime
   dbm decimal difflib dis distutils doctest email encodings ensurepip enum errno faulthandler
   fcntl filecmp fileinput fnmatch fractions ftplib functools gc genericpath getopt getpass
   gettext glob graphlib grp gzip hashlib heapq hmac html http idlelib imaplib imp importlib
   inspect io ipaddress itertools json keyword lib2to3 linecache locale logging lzma mailbox
   mailcap marshal math mimetypes mmap modulefinder msilib msvcrt multiprocessing netrc nis
   nntplib nt ntpath nturl2path numbers opcode operator optparse os ossaudiodev pathlib pdb
   pickle pickletools pipes pkgutil platform plistlib poplib posix posixpath pprint profile
   pstats pty pwd py_compile pyclbr pydoc pydoc_data pyexpat queue quopri random re readline
   reprlib resource rlcompleter runpy sched secrets select selectors shelve shlex shutil signal
   site smtpd smtplib sndhdr socket socketserver spwd sqlite3 sre_compile sre_constants sre_parse
   ssl stat statistics string stringprep struct subprocess sunau symtable sys sysconfig syslog
   tabnanny tarfile telnetlib tempfile termios textwrap this threading time timeit tkinter token
   tokenize tomllib trace traceback tracemalloc tty turtle turtledemo types typing unicodedata
   unittest urllib uu uuid venv warnings wave weakref webbrowser winreg winsound wsgiref xdrlib
   xml xmlrpc zipapp zipfile zipimport zlib zoneinfo`.split(/\s+/u),
);

type TomlTable = Record<string, unknown>;
export type PythonSourceLayout = {
  includesPackage: (name: string) => boolean;
  /** Flit's explicit module can be a single file instead of a regular package. */
  module?: string;
  hasNameClash: (name: string) => boolean;
};

type PackageSelection = Omit<PythonSourceLayout, "hasNameClash">;
const IDENTIFIER = new RegExp(`^(?:${PYTHON_IDENTIFIER_SOURCE})$`, "u");

function table(value: unknown): TomlTable | undefined {
  return isPlainRecord(value) ? value : undefined;
}

function onlyKeys(config: TomlTable, keys: readonly string[]): boolean {
  return Object.keys(config).every((key) => keys.includes(key));
}

function packageName(value: unknown): string | undefined {
  if (typeof value !== "string" || !IDENTIFIER.test(value)) return undefined;
  // The backend's path spelling must agree with the identifier Python actually imports.
  if (normalizePythonIdentifier(value) !== value) return undefined;
  return value;
}

function selectedPackages(
  entries: readonly unknown[],
  nameOf: (value: unknown) => string | undefined,
): PackageSelection | undefined {
  const names = new Set<string>();
  for (const entry of entries) {
    const name = nameOf(entry);
    if (!name) return undefined;
    names.add(name);
  }
  return { includesPackage: (name) => names.has(name.split(".", 1)[0]!) };
}

function srcPackagePath(value: unknown): string | undefined {
  return typeof value === "string" && value.startsWith("src/") ? packageName(value.slice(4)) : undefined;
}

function setuptoolsPackages(config: TomlTable | undefined): PackageSelection | undefined {
  if (!config || config["py-modules"] !== undefined) return undefined;
  if (Array.isArray(config.packages)) {
    const mapping = table(config["package-dir"]);
    if (!mapping || !onlyKeys(mapping, [""]) || mapping[""] !== "src") return undefined;
    const packages = new Set<string>();
    for (const name of config.packages) {
      if (typeof name !== "string" || !name.split(".").every(packageName)) return undefined;
      packages.add(name);
    }
    return { includesPackage: (name) => packages.has(name) };
  }
  if (config["package-dir"] !== undefined) return undefined;
  const packages = table(config.packages);
  const finder = table(packages?.find);
  if (!packages || !onlyKeys(packages, ["find"]) || !finder || !onlyKeys(finder, ["where"])) return undefined;
  const where = finder.where;
  if (!Array.isArray(where) || where.length !== 1 || where[0] !== "src") return undefined;
  return { includesPackage: () => true };
}

function hatchPackages(config: TomlTable | undefined): PackageSelection | undefined {
  const build = table(config?.build);
  if (!build || !onlyKeys(build, ["packages", "targets"])) return undefined;
  const target = table(build.targets)?.wheel;
  const wheel = table(target);
  if (target !== undefined && (!wheel || !onlyKeys(wheel, ["packages"]))) return undefined;
  const packages = wheel?.packages ?? build.packages;
  return Array.isArray(packages) ? selectedPackages(packages, srcPackagePath) : undefined;
}

function poetryPackages(config: TomlTable | undefined): PackageSelection | undefined {
  if (!config || config["package-mode"] === false || !Array.isArray(config.packages)) return undefined;
  if (config.exclude !== undefined || config.include !== undefined || config.build !== undefined) return undefined;
  return selectedPackages(config.packages, (raw) => {
    const item = table(raw);
    if (!item || !onlyKeys(item, ["include", "from"]) || item.from !== "src") return undefined;
    return packageName(item.include);
  });
}

function pdmPackages(config: TomlTable | undefined): PackageSelection | undefined {
  if (config?.distribution === false) return undefined;
  const build = table(config?.build);
  if (!build || !onlyKeys(build, ["includes", "package-dir"]) || !Array.isArray(build.includes)) return undefined;
  if (build["package-dir"] !== undefined && build["package-dir"] !== "src") return undefined;
  return selectedPackages(build.includes, srcPackagePath);
}

function packageSelection(config: TomlTable): PackageSelection | undefined {
  const project = table(config.project);
  const dynamic = project?.dynamic;
  if (Array.isArray(dynamic) && (dynamic.includes("dependencies") || dynamic.includes("optional-dependencies"))) {
    return undefined;
  }
  const build = table(config["build-system"]);
  const tool = table(config.tool);
  if (build?.["backend-path"] !== undefined) return undefined;
  switch (build?.["build-backend"]) {
    case undefined: // The default PEP 517 backend is setuptools.
    case "setuptools.build_meta":
    case "setuptools.build_meta:__legacy__":
      return setuptoolsPackages(table(tool?.setuptools));
    case "flit_core.buildapi": {
      const flit = table(tool?.flit);
      if (flit?.metadata !== undefined) return undefined;
      const name = packageName(table(flit?.module)?.name);
      if (!name) return undefined;
      return { includesPackage: (qualified) => qualified === name || qualified.startsWith(`${name}.`), module: name };
    }
    case "hatchling.build":
      return hatchPackages(table(tool?.hatch));
    case "poetry.core.masonry.api":
      return poetryPackages(table(tool?.poetry));
    case "pdm.backend":
      return pdmPackages(table(tool?.pdm));
  }
  return undefined;
}

function distributionName(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/gu, "-");
}

function dependencyNames(config: TomlTable): ReadonlySet<string> {
  const project = table(config.project);
  const poetry = table(table(config.tool)?.poetry);
  const names = new Set<string>();
  const add = (requirements: unknown): void => {
    if (!Array.isArray(requirements)) return;
    for (const raw of requirements) {
      if (typeof raw !== "string") continue;
      const name = /^\s*([a-z0-9][a-z0-9_.-]*)/iu.exec(raw)?.[1];
      if (name) names.add(distributionName(name));
    }
  };
  add(project?.dependencies);
  for (const requirements of Object.values(table(project?.["optional-dependencies"]) ?? {})) add(requirements);
  for (const requirements of Object.values(table(config["dependency-groups"]) ?? {})) add(requirements);
  const addDependencyTable = (dependencies: unknown): void => {
    for (const name of Object.keys(table(dependencies) ?? {})) {
      if (name !== "python") names.add(distributionName(name));
    }
  };
  addDependencyTable(poetry?.dependencies);
  addDependencyTable(poetry?.["dev-dependencies"]);
  for (const group of Object.values(table(poetry?.group) ?? {})) addDependencyTable(table(group)?.dependencies);
  const pdm = table(table(config.tool)?.pdm);
  for (const requirements of Object.values(table(pdm?.["dev-dependencies"]) ?? {})) add(requirements);
  return names;
}

/** Only the supported declarative layouts supply evidence; distribution metadata by itself does not. */
export function parsePythonSourceLayout(source: string): PythonSourceLayout | null {
  let config: TomlTable;
  try {
    config = parseToml(source);
  } catch {
    return null;
  }
  const selection = packageSelection(config);
  if (!selection) return null;
  const dependencies = dependencyNames(config);
  return { ...selection, hasNameClash: (name) => STDLIB.has(name) || dependencies.has(distributionName(name)) };
}
