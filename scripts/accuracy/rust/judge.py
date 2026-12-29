"""One bounded runner for collection, edit checks and generated programs."""
from pathlib import Path
from tempfile import TemporaryDirectory
import json

from bindings import collect
from model import Project, toolchain
from renames import check_renames, runtime


def main():
    request = json.loads(Path('request.json').read_text(encoding='utf8'))
    action = request['action']
    output = []
    for entry in request['projects']:
        with TemporaryDirectory(dir='/work') as tmp:
            project = Project(Path(tmp), entry)
            if action == 'answers':
                data = collect(project)
                data['cargo'] = {'reason': project.compile_reason, 'metadataError': project.metadata_error,
                                 'targets': len(project.graph['crates'])}
                output.append(data)
            elif action == 'rename':
                output.append(check_renames(project, entry['renames'], before=entry.get('before')))
            elif action == 'runtime':
                output.append(runtime(project))
            else:
                raise ValueError(f'Unknown Rust judge action: {action}')
    tools = toolchain()
    print(json.dumps({'tools': {key: tools[key] for key in ('analyzer', 'rustc')}, 'result': output},
                     separators=(',', ':')))


if __name__ == '__main__':
    main()
