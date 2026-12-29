#!/usr/bin/env python3
"""Verify the public source manifest; optionally create a reproducible source ZIP."""
import argparse, hashlib, pathlib, stat, sys, zipfile
ROOT = pathlib.Path(__file__).resolve().parents[1]
MANIFEST = 'FILES.sha256'
NAME = 'superlyx-workbench-0.1.0'
def file_digest(f):
    h=hashlib.sha256()
    with f.open('rb') as stream:
        for block in iter(lambda:stream.read(1024*1024), b''): h.update(block)
    return h.hexdigest()
def inventory():
    out={}; folded=set()
    for line in (ROOT/MANIFEST).read_text('utf-8').splitlines():
        digest, name=line.split('  ',1); target=pathlib.PurePosixPath(name)
        if (len(digest)!=64 or any(c not in '0123456789abcdef' for c in digest)
            or target.is_absolute() or '\\' in name or '..' in target.parts or ':' in name
            or name==MANIFEST or '.git' in target.parts or name.casefold() in folded):
            raise ValueError('Unsafe or invalid manifest entry: '+name)
        file=ROOT.joinpath(*target.parts)
        if not file.is_file() or file.is_symlink() or ROOT not in file.resolve().parents:
            raise ValueError('Missing or non-regular file: '+name)
        if file_digest(file)!=digest: raise ValueError('Digest mismatch: '+name)
        out[name]=file;folded.add(name.casefold())
    return out
def package(dst):
    files=inventory();files[MANIFEST]=ROOT/MANIFEST
    executables=set((ROOT/'tools/executables.txt').read_text('utf8').splitlines())
    dst=pathlib.Path(dst).resolve()
    if dst==ROOT or ROOT in dst.parents:raise ValueError('Choose an output outside the source tree.')
    dst.parent.mkdir(parents=True,exist_ok=True)
    with zipfile.ZipFile(dst,'w',compression=zipfile.ZIP_DEFLATED,compresslevel=6) as archive:
        for name,p in sorted(files.items()):
            info=zipfile.ZipInfo(NAME+'/'+name,(2026,12,29,0,0,0));info.create_system=3
            info.external_attr=(stat.S_IFREG|(0o755 if name in executables else 0o644))<<16
            info.compress_type=zipfile.ZIP_DEFLATED; archive.writestr(info,p.read_bytes(),compresslevel=6)
    print('SHA256',file_digest(dst),dst.name)
if __name__=='__main__':
    ap=argparse.ArgumentParser(description=__doc__);ap.add_argument('operation',choices=['verify','package']);ap.add_argument('destination',nargs='?');a=ap.parse_args()
    if a.operation=='verify':print('Verified',len(inventory()),'public source/media files.')
    elif not a.destination:ap.error('package requires an output ZIP path')
    else:package(a.destination)
