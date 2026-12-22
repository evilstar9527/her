"""Cloud timer encrypts snapshots with a public cert. Mac pulls and verifies locally."""
import hashlib, io, json, os, sqlite3, subprocess, sys, tarfile, tempfile, time
from pathlib import Path
from contextlib import closing

os.umask(0o077)
now = int(time.time())
home = Path.home()
root = home / '.her'
vault = root / 'vault'
cert = vault / 'restore.pem'
key = vault / 'restore.key'

def publish(target, data):
    tmp = target.with_suffix(target.suffix + '.new')
    with tmp.open('wb') as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, target)

def check(db):
    if db.execute('pragma integrity_check').fetchall() != [('ok',)]:
        raise ValueError('integrity check failed')
    state = {k: json.loads(v) for k,v in db.execute('select name,data from state')}
    notes = state['private/memory.json']['notes']
    if len(set(m['id'] for m in notes)) != len(notes):
        raise ValueError('duplicate memory id')
    return dict(notes=len(notes), steps=len(state['private/runtime.json']),
                history=db.execute('select count(*) from journal').fetchone()[0])

def archive(paths):
    data = io.BytesIO()
    with tarfile.open(fileobj=data, mode='w:gz',dereference=False) as out:
        for name,path in paths:
            if path.exists():
                out.add(path,arcname=name)
    return subprocess.check_output(['openssl','cms','-encrypt','-binary','-outform','DER',
        '-aes-256-gcm',str(cert)],input=data.getvalue())

def rotate(name, data, stamp):
    # Fixed slots, with the first snapshot of each UTC day pinned separately.
    slot = vault / (name+'-%02d.cms' % ((stamp//3600)%48))
    day = vault / (name+'-day-%02d.cms' % ((stamp//86400)%30))
    publish(slot,data)
    if not day.exists() or int(day.stat().st_mtime)//86400 != stamp//86400:
        publish(day,data)
        os.utime(day,(stamp,stamp))
    return slot

def cloud():
    with tempfile.TemporaryDirectory(dir=vault) as wd:
        target = Path(wd)/'companion.sqlite'
        with closing(sqlite3.connect('file:'+str(root/'storage/companion.sqlite')+'?mode=ro',uri=True)) as src, closing(sqlite3.connect(target)) as dst:
            src.backup(dst,pages=128)
            dst.execute('pragma journal_mode=delete')
            counts=check(dst)
        files=[('companion.sqlite',target),('brain',home/'brain'),('direct.json',home/'auth/direct.json'),('github-node.json',home/'auth/github-node.json')]
        files.extend((n,root/n) for n in ('config.json','voice/config.json','voice/history-client.sha256',
                                        'voice/life-health.json','companion','personal.json'))
        data=archive(files)
        slot=rotate('gateway',data,now)
        publish(vault/'latest.cms',data)
        publish(vault/'status.json',json.dumps(dict(at=now*1000,slot=slot.name,
            sha256=hashlib.sha256(data).hexdigest(),**counts)).encode())

def decrypt(data):
    raw=subprocess.check_output(['openssl','cms','-decrypt','-binary','-inform','DER',
        '-recip',str(cert),'-inkey',str(key)],input=data)
    return tarfile.open(fileobj=io.BytesIO(raw),mode='r:gz')

def restore_check(data):
    # No extraction of remote paths, no writes to the running database.
    with decrypt(data) as tar, closing(sqlite3.connect(':memory:')) as db:
        # Restore each regular member in memory. Never follow archive paths.
        files=0
        required={'brain/CORE.md','direct.json','config.json','voice/config.json','companion.sqlite'}
        for member in tar:
            if not member.isfile():
                continue
            if member.name.startswith('/') or '..' in Path(member.name).parts:
                raise ValueError('unsafe snapshot path')
            payload=tar.extractfile(member).read()
            if len(payload)!=member.size:
                raise ValueError('incomplete snapshot')
            if member.name in required and not payload:
                raise ValueError('empty recovery file')
            if member.name in required and member.name.endswith('.json'):
                if not isinstance(json.loads(payload),dict):
                    raise ValueError('invalid configuration')
            required.discard(member.name)
            files+=1
        if required:
            raise ValueError('missing recovery files')
        db.deserialize(tar.extractfile('companion.sqlite').read())
        db.execute('pragma trusted_schema=off')
        counts=check(db)
        with closing(sqlite3.connect(':memory:')) as restored:
            db.backup(restored)
            restored.execute('pragma trusted_schema=off')
            if check(restored)!=counts:
                raise ValueError('restore roundtrip mismatch')
            for line, in restored.execute('select line from journal'):
                if not isinstance(json.loads(line),dict):
                    raise ValueError('invalid journal')
            restored.execute('begin immediate')
            restored.execute('create table restore_test(id integer)')
            restored.rollback()
        return dict(files=files,**counts)

def pull():
    ssh=['/usr/bin/ssh','-o','BatchMode=yes','-o','ConnectTimeout=10',os.environ.get('HER_VAULT_HOST','her-gateway'),'cat']
    path='/srv/her/.her/vault/'
    status=json.loads(subprocess.check_output(ssh+[path+'status.json'],timeout=25))
    stamp=status['at']//1000
    if not -300<=now-stamp<=7200:
        raise ValueError('stale backup')
    data=subprocess.check_output(ssh+[path+'latest.cms'],timeout=90)
    if hashlib.sha256(data).hexdigest()!=status['sha256']:
        raise ValueError('archive mismatch')
    counts=restore_check(data)
    if any(status[k]!=v for k,v in counts.items() if k!='files'):
        raise ValueError('restore mismatch')
    rotate('gateway',data,stamp)
    local=archive([('brain',home/'brain')])
    with decrypt(local) as tar:
        if tar.extractfile('brain/CORE.md').read()!=(home/'brain/CORE.md').read_bytes():
            raise ValueError('brain mismatch')
    rotate('brain',local,now)
    publish(vault/'verified.json',json.dumps(dict(at=now*1000,snapshot=stamp*1000,**counts)).encode())
    print('Restored and verified',counts)

if __name__=='__main__':
    {'cloud':cloud,'pull':pull}[sys.argv[1]]()
