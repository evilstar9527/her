"""Private offline source snapshot. No user data, credential files or installed packages."""
import hashlib,json,tarfile,subprocess,os,sys,time
from pathlib import Path
os.umask(0o077)
out=Path.home()/'.her/releases'/str(time.time_ns())
out.mkdir(parents=True)
files=set(subprocess.check_output(['git','ls-files','-z','--cached','--others','--exclude-standard']).decode().strip('\0').split('\0'))
digest=lambda b:hashlib.sha256(b).hexdigest()
manifest={}
with tarfile.open(out/'source.tar.gz','x:gz') as tar:
 for f in sorted(files):
  p=Path(f)
  if p.parts[0]=='brain' or not p.is_file(): continue
  if p.is_symlink() or p.suffix in ('.key','.pem','.sqlite','.apk') or p.name.startswith('.env'):raise ValueError(f)
  manifest[f]=digest(p.read_bytes())
  tar.add(f,recursive=False)
with tarfile.open(out/'source.tar.gz') as tar:
 if {m.name:digest(tar.extractfile(m).read()) for m in tar}!=manifest:raise ValueError('archive mismatch')
deps={str(p):digest(p.read_bytes()) for p in Path('src').rglob('package.json') if 'node_modules' in p.parts}
meta=dict(dependencies=deps,protocol=2,base=subprocess.check_output(['git','rev-parse','HEAD']).decode().strip(),node=subprocess.check_output(['node','-v']).decode().strip(),files=manifest)
if len(sys.argv)>1:
 apk=Path(sys.argv[1])
 meta['apk']={apk.name:digest(apk.read_bytes())}
(out/'manifest.json').write_text(json.dumps(meta,sort_keys=True,indent=2))
print(out,len(manifest),digest((out/'manifest.json').read_bytes()))
