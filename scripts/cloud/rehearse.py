"""Verify a local encrypted snapshot with no live device or model credentials."""
import os,subprocess,tempfile,shutil
from pathlib import Path
import vault
os.umask(0o077)
source=max(vault.vault.glob('gateway-[0-9][0-9].cms'),key=lambda p:p.stat().st_mtime)
data=source.read_bytes()
print('Verified',vault.restore_check(data))
with tempfile.TemporaryDirectory(dir='/tmp') as tmp,vault.decrypt(data) as tar:
    root=Path(tmp)/'.her'
    (root/'storage').mkdir(parents=True)
    (root/'storage/companion.sqlite').write_bytes(tar.extractfile('companion.sqlite').read())
    env=dict(TMPDIR=tmp,HOME=tmp,HER_HOME=str(root),HER_BRAIN=tmp+'/brain',HER_QUIET='1',HER_NET_CHECK='0',HER_OFFLINE='1',HER_REHEARSAL='1',PATH='/usr/bin:/bin')
    def run(script):
        subprocess.run([shutil.which('node'),'scripts/cloud/'+script],cwd=Path(__file__).resolve().parents[2],env=env,timeout=40,check=True)
    run('rehearse.mjs')
    env.update(HER_EDGE_DIR=tmp+'/auth',HER_SOCKET_ROOT=tmp,HER_SERVICES='1',HER_ROUTED='1',NODE_PATH=str(Path.home()/'.her/voice/node_modules'))
    run('rehearse-services.mjs')
