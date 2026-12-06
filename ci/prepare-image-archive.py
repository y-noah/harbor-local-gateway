#!/usr/bin/env python3
"""Keep only the modern Docker manifest and its regular-file payloads."""
import importlib.util
import json
import os
from pathlib import Path, PurePosixPath
import sys
import tarfile
import tempfile

spec=importlib.util.spec_from_file_location('deployment_guard',Path(__file__).with_name('deploy-wrapper.py'))
guard=importlib.util.module_from_spec(spec)
spec.loader.exec_module(guard)

def prepare(source,target,image):
    source,target=Path(source),Path(target)
    if source.resolve()==target.resolve():raise ValueError('Source and target must differ')
    descriptor,temporary=tempfile.mkstemp(prefix='harbor-image-',suffix='.tar',dir=target.parent)
    os.close(descriptor)
    try:
        with tarfile.open(source,'r:') as incoming:
            members={}
            for member in incoming:
                if member.name in members or len(members)>=512:raise ValueError('Duplicate or excessive archive entries')
                members[member.name]=member
            manifest=members.get('manifest.json')
            if not manifest or not manifest.isfile() or manifest.size>1024*1024:raise ValueError('Invalid manifest')
            records=json.load(incoming.extractfile(manifest))
            if not isinstance(records,list) or len(records)!=1 or not isinstance(records[0],dict) or records[0].get('RepoTags')!=[image]:
                raise ValueError('Only the exact service image is allowed')
            record=records[0]
            if not isinstance(record.get('Config'),str) or not isinstance(record.get('Layers'),list) or not record['Layers'] or not all(isinstance(layer,str) for layer in record['Layers']):
                raise ValueError('Invalid image references')
            selected=['manifest.json',record['Config'],*record['Layers']]
            if len(set(selected))!=len(selected):raise ValueError('Duplicate image references')
            total=0
            with tarfile.open(temporary,'w') as outgoing:
                for name in selected:
                    path=PurePosixPath(name)
                    member=members.get(name)
                    if path.is_absolute() or '..' in path.parts or not member or not member.isfile():
                        raise ValueError('Unsafe image reference')
                    total+=member.size
                    if total>guard.MAX_ARCHIVE_BYTES:raise ValueError('Image exceeds size limit')
                    header=tarfile.TarInfo(name);header.size=member.size;header.mode=0o644
                    outgoing.addfile(header,incoming.extractfile(member))
        # Legacy VERSION/json files and symlinks are never extracted or sent to the deployment host.
        guard.validate_archive(temporary,image)
        os.replace(temporary,target)
    finally:
        Path(temporary).unlink(missing_ok=True)

if __name__=='__main__':
    try:
        if len(sys.argv)!=4:raise ValueError('Expected source, target and image')
        prepare(*sys.argv[1:])
        print('Immutable image archive prepared and validated')
    except (ValueError,OSError,tarfile.TarError) as error:
        print('Image archive preparation failed: '+type(error).__name__,file=sys.stderr)
        sys.exit(1)
