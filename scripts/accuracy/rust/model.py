"""Cargo describes targets without resolving dependencies or executing project code."""
from functools import lru_cache
from pathlib import Path, PurePosixPath
import json
import subprocess
import tomllib


def run(args, root, *, source=None, timeout=90):
    return subprocess.run(args, cwd=root, input=source, capture_output=True,
                          timeout=timeout, check=False)


def checked(args, root, *, source=None):
    result = run(args, root, source=source)
    if result.returncode:
        raise RuntimeError(f'{args[0]} {args[1]} failed: {result.stderr.decode(errors="replace")}')
    return result.stdout


def safe_path(root, name):
    path = PurePosixPath(name)
    if (not path.parts or path.is_absolute() or '..' in path.parts or '\\' in name
            or ':' in name or path.as_posix() != name
            or any(part in {'.cargo', '.git', 'target', 'rust-toolchain', 'rust-toolchain.toml',
                            'rust-project.json'} for part in path.parts)):
        raise ValueError(f'Unsafe Rust judge path: {name}')
    return root / path


def put(root, files):
    for file, text in files.items():
        target = safe_path(root, file)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text, encoding='utf8')


@lru_cache(maxsize=1)
def toolchain():
    root = Path('/work')
    return {
        'analyzer': checked(['rust-analyzer', '--version'], root).decode().strip(),
        'rustc': checked(['rustc', '--version'], root).decode().strip(),
        'sysroot': checked(['rustc', '--print', 'sysroot'], root).decode().strip(),
        'cfg': checked(['rustc', '--print', 'cfg'], root).decode().splitlines(),
    }


def loose_manifest(files):
    roots = [file for file in ('src/lib.rs', 'src/main.rs', 'lib.rs', 'main.rs') if file in files]
    if not roots:
        roots = [file for file in files if file.endswith('.rs')]
    if len(roots) != 1:
        if roots == ['src/lib.rs', 'src/main.rs']:
            return '[package]\nname = "probe"\nversion = "0.0.0"\nedition = "2024"\n', roots
        return None, roots
    # A loose fixture need not be an executable even when its filename is main.rs.
    return ('[package]\nname = "probe"\nversion = "0.0.0"\nedition = "2024"\n'
            'autobins = false\n[lib]\npath = ' + json.dumps(roots[0]) + '\n'), roots


def crate_name(name):
    return name.replace('-', '_')


def is_library(target):
    return any(kind in {'lib', 'rlib', 'staticlib', 'cdylib', 'dylib', 'proc-macro'}
               for kind in target['kind'])


def cfg_matches(expr, cfg):
    """Evaluate Cargo's target predicate, not Rust source syntax."""
    if expr is None or expr == 'x86_64-unknown-linux-gnu':
        return True
    if not expr.startswith('cfg('):
        return False
    # TOML's list parser does not handle nested cfg predicates. Split only top-level commas.
    def evaluate(text):
        text = text.strip()
        if '(' not in text:
            return text.replace(' = ', '=') in cfg
        op, _, tail = text.partition('(')
        depth, start, args = 0, 0, []
        for i, char in enumerate(tail[:-1]):
            if char == '(':
                depth += 1
            elif char == ')':
                depth -= 1
            elif char == ',' and not depth:
                args.append(evaluate(tail[start:i]))
                start = i + 1
        if tail[start:-1].strip():
            args.append(evaluate(tail[start:-1]))
        if op == 'all':
            return all(args)
        if op == 'any':
            return any(args)
        if op == 'not' and len(args) == 1:
            return not args[0]
        raise ValueError(f'Unrecognized Cargo target predicate: {expr}')
    return evaluate(expr[4:-1])


class Project:
    def __init__(self, root, entry):
        self.root = root
        self.files = entry['files']
        self.sources = [file for file in self.files if file.endswith('.rs')]
        self.features = entry.get('features', [])
        self.missing = entry.get('missing', False)
        self.loose = []
        put(root, self.files)
        if 'Cargo.toml' not in self.files:
            generated, self.loose = loose_manifest(self.files)
            if generated:
                put(root, {'Cargo.toml': generated})
        self.metadata_error = None
        self.packages = []
        if (root / 'Cargo.toml').exists():
            args = ['cargo', 'metadata', '--no-deps', '--offline', '--format-version=1']
            result = run(args, root)
            if result.returncode:
                self.metadata_error = result.stderr.decode().strip().replace(f'{root}/', '')
            else:
                self.packages = json.loads(result.stdout)['packages']
        if not self.packages and not self.loose:
            _, self.loose = loose_manifest(self.files)
        self.compile_reason = self.check_safety()
        self.graph = self.crate_graph()
        put_graph(root, self.graph)

    def check_safety(self):
        # Ignore corpus .cargo/config and toolchain files; they never enter the container.
        # Never invoke cargo check on a graph with a build script, proc macro or missing registry input.
        if not self.packages:
            return 'no valid Cargo graph'
        packages = {Path(p['manifest_path']).parent for p in self.packages}
        for file in self.files:
            if not file.endswith('Cargo.toml'):
                continue
            manifest = tomllib.loads(self.files[file])
            if any(key in manifest for key in ('patch', 'replace')):
                return 'Cargo dependency overrides not replayed'
            package = manifest.get('package', {})
            if package.get('build') or (package.get('build') is not False
                                        and (self.root / file).with_name('build.rs').exists()):
                return 'build script not run'
            if manifest.get('lib', {}).get('proc-macro'):
                return 'procedural macro not run'
        for package in self.packages:
            for target in package['targets']:
                if {'custom-build', 'proc-macro'}.intersection(target['kind']):
                    return 'build script or procedural macro not run'
                if not Path(target['src_path']).is_relative_to(self.root):
                    return 'Cargo target outside the sealed source tree'
            for dep in package['dependencies']:
                if not dep.get('path') or Path(dep['path']) not in packages:
                    return 'dependencies not supplied'
        return None

    def crate_graph(self):
        platform = toolchain()['cfg']
        crates = []
        by_dir = {Path(p['manifest_path']).parent: p for p in self.packages}
        enabled = {p['id']: set() for p in self.packages}
        optional = {p['id']: set() for p in self.packages}
        for package in self.packages:
            chosen = enabled[package['id']]
            chosen.update(f for f in self.features if f in package['features'])
            if 'default' in package['features']:
                chosen.add('default')
        while True:
            before = sum(map(len, enabled.values())) + sum(map(len, optional.values()))
            for package in self.packages:
                chosen = enabled[package['id']]
                activations = optional[package['id']]
                forwarded = {}
                for feature in list(chosen):
                    for entry in package['features'].get(feature, []):
                        if entry.startswith('dep:'):
                            activations.add(entry[4:])
                        elif '/' in entry:
                            dep, _, value = entry.partition('/')
                            forwarded.setdefault(dep.rstrip('?'), set()).add(value)
                            if not dep.endswith('?'):
                                activations.add(dep)
                        else:
                            chosen.add(entry)
                            activations.add(entry)
                for dep in package['dependencies']:
                    name = dep['rename'] or dep['name']
                    if dep['kind'] == 'build' or not cfg_matches(dep['target'], platform):
                        continue
                    if dep['optional'] and name not in activations:
                        continue
                    local = by_dir.get(Path(dep.get('path') or '/outside'))
                    if local:
                        local_enabled = enabled[local['id']]
                        local_enabled.update(dep['features'])
                        local_enabled.update(forwarded.get(name, ()))
                        if dep['uses_default_features'] and 'default' in local['features']:
                            local_enabled.add('default')
            if before == sum(map(len, enabled.values())) + sum(map(len, optional.values())):
                break
        members = {}
        targets = []
        for package in sorted(self.packages, key=lambda each: each['manifest_path']):
            for target in sorted(package['targets'], key=lambda each: each['src_path']):
                if {'custom-build', 'proc-macro'}.intersection(target['kind']):
                    continue
                if not Path(target['src_path']).is_relative_to(self.root):
                    continue
                if not set(target.get('required-features', [])).issubset(enabled[package['id']]):
                    continue
                if is_library(target):
                    members[package['id']] = (len(targets), crate_name(target['name']))
                targets.append((package, target))
        for index, (package, target) in enumerate(targets):
            own = members.get(package['id'])
            # Test-enabled IDE view. This includes #[cfg(test)] modules, like rust-analyzer's Cargo view.
            dependencies = {own[1]: own[0]} if own and own[0] != index else {}
            for dep in package['dependencies']:
                if dep['kind'] == 'build' or not cfg_matches(dep['target'], platform):
                    continue
                name = dep['rename'] or dep['name']
                if dep['optional'] and name not in optional[package['id']]:
                    continue
                local = by_dir.get(Path(dep.get('path') or '/outside'))
                member = local and members.get(local['id'])
                if member:
                    dependencies[crate_name(dep['rename']) if dep['rename'] else member[1]] = member[0]
            flags = ['test', *[f'feature={json.dumps(feature)}' for feature in sorted(enabled[package['id']])]]
            parent = Path(package['manifest_path']).parent
            crates.append({
                'display_name': crate_name(target['name']),
                'root_module': target['src_path'],
                'edition': target['edition'],
                'version': package['version'],
                'deps': [{'crate': i, 'name': name} for name, i in sorted(dependencies.items())],
                'cfg': [*platform, *flags],
                'is_workspace_member': True,
                'source': {'include_dirs': [str(parent)], 'exclude_dirs': []},
                'env': {'CARGO_MANIFEST_DIR': str(parent), 'CARGO_PKG_NAME': package['name'],
                        'CARGO_PKG_VERSION': package['version']},
            })
        for i, root in enumerate(self.loose if not crates else []):
            crates.append({'root_module': root, 'display_name': f'loose_{i}', 'edition': '2024',
                           'deps': [], 'cfg': [*platform, 'test'], 'is_workspace_member': True})
        if not crates:
            raise ValueError('No analyzable Rust targets')
        sysroot = toolchain()['sysroot']
        return {'sysroot': sysroot, 'sysroot_src': f'{sysroot}/lib/rustlib/src/rust/library', 'crates': crates}


def put_graph(root, graph):
    # Always point the analyzer at this JSON file, never at a Cargo manifest.
    # RA's ProjectJson project is not eligible for Cargo build-script execution.
    (root / 'rust-project.json').write_text(json.dumps(graph), encoding='utf8')
