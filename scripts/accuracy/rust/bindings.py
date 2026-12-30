"""Read rust-analyzer's physical UTF-16 locations, not its presentation strings."""
from collections import defaultdict
from pathlib import Path
from urllib.parse import unquote, urlparse
import json
import re
import subprocess

from model import checked


OPERATORS = {'BIN_EXPR', 'PREFIX_EXPR', 'INDEX_EXPR', 'TRY_EXPR'}
SPECIAL = {
    'BIN_EXPR': {'+', '-', '*', '/', '%', '&', '|', '^', '<<', '>>', '+=', '-=', '*=',
                 '/=', '%=', '&=', '|=', '^=', '<<=', '>>=', '==', '!=', '<', '>', '<=', '>='},
    'PREFIX_EXPR': {'-', '!', '*'}, 'INDEX_EXPR': {'['}, 'TRY_EXPR': {'?'},
}


def utf16(text):
    return len(text.encode('utf-16-le')) // 2


def parse(project, raw):
    return json.loads(checked(['rust-analyzer', 'parse', '--json'], project.root, source=raw))


def explicit_format_names(project, arguments):
    # Parse the argument suffix using the analyzer's own format-argument grammar.
    # A comma and `name =` in a generic type are not a named format argument.
    tree = parse(project, b'fn probe() { builtin #format_args(' + arguments + b') }')
    stack = [tree]
    while stack:
        node = stack.pop()
        if node['kind'] == 'FORMAT_ARGS_EXPR':
            return {part['children'][0]['text'].removeprefix('r#')
                    for arg in node['children'] if arg['kind'] == 'FORMAT_ARGS_ARG'
                    for part in arg['children'] if part['kind'] == 'NAME'}
        stack.extend(reversed(node.get('children', ())))
    raise ValueError('Rust analyzer did not parse the format-argument probe')


def format_strings(project, raw, children, position, strings):
    # The pinned analyzer highlights explicit placeholders as variables and can
    # navigate to a same-named local instead of the named argument.
    has_assignment = any(child['kind'] == 'EQ' for child in children)
    for literal in children:
        if literal['kind'] != 'STRING':
            continue
        names = ()
        if has_assignment:
            names = explicit_format_names(project, raw[literal['start'][0]:children[-1]['start'][0]])
        strings.append((position(literal['start']), position(literal['end']), names))


def lex(project, text):
    raw = text.encode()
    tree = parse(project, raw)
    starts = [0]
    starts.extend(i + 1 for i, byte in enumerate(raw) if byte == 10)

    def position(point):
        byte, line, _ = point
        return line + 1, utf16(raw[starts[line]:byte].decode()) + 1

    strings = []
    tokens = {}
    extra = {}
    stack = [(tree, ())]
    while stack:
        node, parents = stack.pop()
        kind = node['kind']
        children = node.get('children')
        if children is not None:
            if kind == 'TOKEN_TREE':
                format_strings(project, raw, children, position, strings)
            stack.extend((child, (*parents, kind)) for child in reversed(children))
            continue
        if not parents:
            continue
        parent = parents[-1]
        name = node['text']
        role = None
        if kind in {'IDENT', 'LIFETIME_IDENT', 'SELF_TYPE_KW', 'SELF_KW', 'SUPER_KW', 'CRATE_KW'}:
            if 'TOKEN_TREE' in parents and 'MACRO_RULES' in parents:
                continue
            if 'TOKEN_TREE' in parents and 'ATTR' in parents:
                if name not in {'Clone', 'Copy', 'Debug', 'Default', 'Eq', 'Hash', 'Ord', 'PartialEq', 'PartialOrd'}:
                    continue
                role = 'attribute-token'
            elif parent == 'NAME' and len(parents) > 1 and parents[-2] == 'RENAME':
                role = 'alias'
            elif parent == 'NAME' and len(parents) > 1 and parents[-2] == 'MODULE':
                role = 'module-name'
            elif parent == 'NAME' or (kind == 'LIFETIME_IDENT' and {'LABEL', 'LIFETIME_PARAM'}.intersection(parents)):
                role = 'name'
            elif 'USE' in parents:
                role = 'import'
            elif 'TOKEN_TREE' in parents:
                role = 'macro-token'
            elif 'MACRO_CALL' in parents:
                role = 'macro'
            elif 'FIELD_EXPR' == parent or ('FIELD_EXPR' in parents[-2:] and parent == 'NAME_REF'):
                role = 'member'
            elif 'METHOD_CALL_EXPR' in parents[-2:]:
                role = 'member-call'
            elif kind == 'LIFETIME_IDENT':
                role = 'lifetime'
            elif parent in {'NAME_REF', 'PATH_SEGMENT'}:
                role = 'use'
        elif parent == 'NAME_REF' and kind == 'INT_NUMBER':
            role = 'tuple-field'
        elif parent in OPERATORS and name in SPECIAL[parent]:
            role = 'operator'
        if role:
            tokens[position(node['start'])] = {'name': name, 'role': role}
        if kind in {'INNER_DOC_COMMENT', 'OUTER_DOC_COMMENT'}:
            # Markdown links can be queried at their label (or explicit destination). The analyzer,
            # not this candidate matcher, decides whether the destination is a Rust intra-doc link.
            _, line, _ = node['start']
            if '\n' in name:
                continue
            offset = utf16(raw[starts[line]:node['start'][0]].decode())
            for match in re.finditer(r'(?<!!)\[`?([\w:#]+)`?\](?:\(`?([\w:#]+)`?\))?', name):
                group = 2 if match.group(2) else 1
                written = match.group(group)
                index = match.start(group) + written.rfind('::') + 2 if '::' in written else match.start(group)
                extra[line + 1, offset + utf16(name[:index]) + 1] = {
                    'name': name[index:match.end(group)], 'role': 'doc-link',
                }
    return tokens, extra, strings


def file_path(uri):
    url = urlparse(uri)
    if url.scheme != 'file' or url.netloc:
        return None
    return Path(unquote(url.path))


def place(where):
    return where['line'] + 1, where['character'] + 1


def lsif(project):
    output = checked(['rust-analyzer', 'lsif', str(project.root / 'rust-project.json'),
                      '--exclude-vendored-libraries'], project.root)
    ranges, documents, next_sets, definitions, items = {}, {}, {}, {}, {}
    owners = {}
    for line in output.splitlines():
        row = json.loads(line)
        match row['label']:
            case 'metaData':
                if row['positionEncoding'] != 'utf-16':
                    raise ValueError('Rust analyzer changed LSIF position encoding')
            case 'document':
                documents[row['id']] = file_path(row['uri'])
            case 'range':
                ranges[row['id']] = (place(row['start']), place(row['end']))
            case 'contains':
                for item in row['inVs']:
                    owners[item] = row['outV']
            case 'next':
                next_sets[row['outV']] = row['inV']
            case 'textDocument/definition':
                definitions[row['outV']] = row['inV']
            case 'item':
                if not row.get('property'):
                    items[row['outV']] = row['inVs']
    file_ids = {project.root / file: i for i, file in enumerate(project.sources)}
    seen = {file_ids[file] for file in documents.values() if file in file_ids}
    bindings = defaultdict(set)
    for item, result_set in next_sets.items():
        path = documents[owners[item]]
        if path not in file_ids:
            continue
        location = (file_ids[path], *ranges[item][0])
        for target in items.get(definitions.get(result_set), ()):
            file = documents[owners[target]]
            start, end = ranges[target]
            # An out-of-line module opens its entire file rather than a name token.
            module = start == (1, 1) and end[0] > start[0]
            bindings[location].add((file_ids.get(file, -1), *start, module, '' if file in file_ids else str(file)))
        if not bindings[location]:
            # LSIF can emit an occurrence for a Rust primitive or a built-in attribute without a source definition.
            bindings[location].add((-1, 0, 0, False, '<builtin>'))
    return bindings, seen


class LanguageServer:
    def __init__(self, project):
        self.root = project.root
        self.files = {project.root / file: i for i, file in enumerate(project.sources)}
        self.uris = [file.as_uri() for file in self.files]
        self.versions = defaultdict(int)
        self.process = subprocess.Popen(['rust-analyzer'], cwd=project.root, stdin=subprocess.PIPE,
                                        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        self.id = 0

    def send(self, **payload):
        message = json.dumps({'jsonrpc': '2.0', **payload}).encode()
        self.process.stdin.write(f'Content-Length: {len(message)}\r\n\r\n'.encode() + message)
        self.process.stdin.flush()

    def receive(self):
        length = None
        while True:
            line = self.process.stdout.readline()
            if not line:
                raise RuntimeError('Rust analyzer language server exited during a request')
            if line == b'\r\n':
                break
            if line.lower().startswith(b'content-length:'):
                length = int(line.split(b':', 1)[1])
        if length is None:
            raise RuntimeError('Rust analyzer language server omitted the message length')
        message = json.loads(self.process.stdout.read(length))
        if 'method' in message and 'id' in message:
            if message['method'] == 'workspace/configuration':
                self.send(id=message['id'], result=[None] * len(message['params']['items']))
            elif message['method'] == 'window/workDoneProgress/create':
                self.send(id=message['id'], result=None)
            else:
                self.send(id=message['id'], error={'code': -32601, 'message': 'Unsupported client request'})
        return message

    def request(self, method, params):
        self.id += 1
        self.send(id=self.id, method=method, params=params)
        while True:
            reply = self.receive()
            if 'method' not in reply and reply.get('id') == self.id:
                if 'error' in reply:
                    raise RuntimeError(f'Rust analyzer {method}: {reply["error"]}')
                return reply['result']

    def initialize(self):
        init = self.request('initialize', {
            'processId': None,
            'rootUri': self.root.as_uri(),
            'capabilities': {'experimental': {'serverStatusNotification': True},
                             'textDocument': {'definition': {'linkSupport': True}}},
            'initializationOptions': {
                'linkedProjects': [str(self.root / 'rust-project.json')],
                'procMacro': {'enable': False},
                'cargo': {'buildScripts': {'enable': False}},
                'checkOnSave': False,
                'cachePriming': {'enable': False},
                'numThreads': 2,
            },
        })
        legend = init['capabilities']['semanticTokensProvider']['legend']['tokenTypes']
        self.variable_token = legend.index('variable')
        self.send(method='initialized', params={})
        while True:
            status = self.receive()
            if status.get('method') == 'experimental/serverStatus' and status['params']['quiescent']:
                if status['params']['health'] == 'error':
                    raise RuntimeError(f'Rust analyzer could not load the project: {status["params"]}')
                return

    def change(self, file, text):
        version = self.versions[file]
        self.versions[file] += 1
        document = {'uri': self.uris[file], 'version': version}
        if not version:
            self.send(method='textDocument/didOpen',
                      params={'textDocument': {**document, 'languageId': 'rust', 'text': text}})
        else:
            self.send(method='textDocument/didChange',
                      params={'textDocument': document, 'contentChanges': [{'text': text}]})

    def captures(self, file, text, strings):
        if not strings:
            return {}
        # Read analyzer-issued ranges inside string tokens. Numeric arguments,
        # escaped braces and ordinary string text are not variable highlights.
        answer = self.request('textDocument/semanticTokens/full', {
            'textDocument': {'uri': self.uris[file]},
        })
        result = {}
        line, col = 1, 1
        lines = text.split('\n')
        ranges = iter(sorted(strings))
        start, end, named = next(ranges)
        stream = iter((answer or {}).get('data', ()))
        for dl, dc, length, kind, _ in zip(stream, stream, stream, stream, stream, strict=True):
            line += dl
            col = dc + 1 if dl else col + dc
            if kind != self.variable_token:
                continue
            here = line, col
            while here >= end:
                entry = next(ranges, None)
                if entry is None:
                    return result
                start, end, named = entry
            if start < here and (line, col + length) <= end:
                encoded = lines[line - 1].encode('utf-16-le')
                name = encoded[2 * (col - 1):2 * (col - 1 + length)].decode('utf-16-le')
                if name not in named:
                    result[here] = {'name': name, 'role': 'format-capture'}
        return result

    def definition(self, at, info):
        file, line, col = at
        shift = int(info['role'] != 'operator' and len(info['name']) > 1)
        answer = self.request('textDocument/definition', {
            'textDocument': {'uri': self.uris[file]},
            'position': {'line': line - 1, 'character': col - 1 + shift},
        })
        targets = set()
        for item in answer or []:
            target = file_path(item.get('targetUri', item.get('uri')))
            if target is None:
                continue
            selection = item.get('targetSelectionRange') or item['range']
            start, end = selection['start'], selection['end']
            module = place(start) == (1, 1) and end['line'] > start['line']
            targets.add((self.files.get(target, -1), *place(start), module,
                         '' if target in self.files else str(target)))
        return targets

    def close(self):
        try:
            self.request('shutdown', None)
            self.send(method='exit')
        finally:
            if self.process.poll() is None:
                self.process.kill()
            self.process.wait()


def lsp_bindings(project, candidates, templates):
    # Static LSIF omits these editor operations and the names inside format strings.
    wanted = [(at, info) for at, info in candidates.items() if not project.missing or info['role'] == 'doc-link']
    if not wanted and not templates:
        return {}
    lsp = LanguageServer(project)
    result = {}
    try:
        lsp.initialize()
        for file, strings in templates.items():
            for pos, info in lsp.captures(file, project.files[project.sources[file]], strings).items():
                wanted.append(((file, *pos), info))
        for at, info in wanted:
            targets = lsp.definition(at, info)
            if info['role'] == 'operator':
                # Ordinary punctuation is not a navigation question.
                targets = {target for target in targets if target[0] >= 0}
            # Syntax highlighting also labels format types such as `x` as
            # variables. Only the name binding makes an occurrence scoreable.
            if targets:
                result[at] = info, targets
    finally:
        lsp.close()
    return result


def collect(project):
    files = project.sources
    bindings, seen = lsif(project)
    sites, declarations, extras, templates = [], [], {}, {}
    parsed = []
    for i, file in enumerate(files):
        found, doc, strings = lex(project, project.files[file])
        if strings:
            templates[i] = strings
        parsed.append(found)
        for key, info in doc.items():
            extras[i, *key] = info
        for key, info in found.items():
            if info['role'] == 'operator':
                extras[i, *key] = info
    for at, (info, targets) in lsp_bindings(project, extras, templates).items():
        bindings[at].update(targets)
        i, *place = at
        parsed[i][tuple(place)] = info
    for i, found in enumerate(parsed):
        for (line, col), info in sorted(found.items()):
            at = (i, line, col)
            name, role = info['name'], info['role']
            targets = sorted(bindings.get(at, ()))
            if role == 'operator' and not targets:
                continue
            if role == 'use' and name in {'self', 'super', 'crate', 'Self'} and not targets:
                continue
            own = [target[:3] for target in targets if target[0] >= 0]
            external = [target for target in targets if target[0] < 0]
            # For shorthand fields one token denotes two legitimate bindings. A definition at that
            # position is not also a use of itself; the other target remains a reference.
            module = any(target[3] for target in targets)
            declared = at in own and not module
            if declared:
                declarations.append({'at': at, 'optional': [p for p in own if p != at]})
            site = {'at': at, 'name': name, 'role': 'decl' if declared and len(own) == 1 else role,
                    'targets': own, 'alternates': []}
            if role == 'module-name' and module and own:
                # A module declaration may navigate to its body or to the mod item itself.
                site['alternates'] = [at]
            if not own:
                if external:
                    site['reason'] = 'builtin or toolchain' if all(t[4] == '<builtin>' for t in external) else 'outside source'
                else:
                    category = {'macro-token': 'macro token', 'doc-link': 'unresolved doc link',
                                'alias': 'unresolved alias', 'operator': 'unresolved operator'}
                    site['reason'] = ('file not in analyzer view' if i not in seen
                                      else category.get(role, 'unresolved or inactive name'))
                    site['unknown'] = True
            if module:
                site['module'] = True
            if declared:
                site['declares'] = True
            sites.append(site)
    # Require a nonempty oracle for an actually loaded source project. A source-only
    # inventory of unknown names is not an acceptable replacement for a failed tool.
    if not seen and any(parsed):
        raise RuntimeError('rust-analyzer returned no source documents')
    return {'files': files, 'sites': sites, 'declarations': declarations}
