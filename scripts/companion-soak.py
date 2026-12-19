"""Six-hour passive monitor. Save aggregate counters only, never notification or call content."""
import datetime, hashlib, json, os, pathlib, re, subprocess, sys, time

home = pathlib.Path.home()
voice = home / '.her/voice'
adb = home / 'Library/Android/sdk/platform-tools/adb'
out = pathlib.Path(sys.argv[1])
os.umask(0o077)
out.mkdir(parents=True, exist_ok=True)
start = int(sys.argv[2])
end = start + 21600

def run(*args):
    return subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          text=True, timeout=12).stdout.strip()

def read(name):
    return json.loads((voice/name).read_text())

def sample(deep):
    row = {'at':int(time.time())}
    try:
        cfg = read('android-health.json')
        row.update(health=cfg['status'], healthAt=cfg['checkedAt']//1000)
        row['streams'] = run('/usr/sbin/lsof','-nP','-iTCP:18765','-sTCP:ESTABLISHED').count('(ESTABLISHED)')
        row['seconds'] = read('usage.json').get(datetime.date.today().isoformat(),0)
        if not deep: return row
        def shell(cmd):
            return run(str(adb),'-s',cfg['serial'],'shell',cmd)
        if hashlib.sha256(shell('getprop ro.serialno').encode()).hexdigest()!=cfg['identity']:
            row['missing']=True
            return row
        uid = re.search(r'uid:(\d+)',shell('cmd package list packages -U org.example.companion'))[1]
        tag='u0a'+str(int(uid)-10000)
        values = shell("""dumpsys battery | grep -E 'powered:|Charge counter:|level:|temperature:'
dumpsys window policy | grep -E '^ +showing=' | head -1
dumpsys power | grep -E 'mWakefulness=|^ +PARTIAL_WAKE_LOCK +.*Companion:Call' | cut -c1-100
dumpsys activity service org.example.companion/.Food navigation | grep 'Navigation samples='
for name in org.example.companion org.example.companion:actions companion.workspace; do echo "$name=$(pidof "$name")"; done
am broadcast -n 'org.example.companion/.Health$Probe' --ez taskProbe true | grep 'completed:'
dumpsys batterystats --charged org.example.companion | grep -E '^ +UID __UID__:' | head -1 | cut -c1-700""".replace("__UID__",tag))
        for key,field in [('navigation','Navigation samples='),('level','level: '),('temp','temperature: '),('charge','Charge counter: '),('pid','org.example.companion='),('worker','org.example.companion:actions='),('display','companion.workspace='),('channel','result=')]:
            v = re.search(re.escape(field)+r'(\d+)',values)
            if v: row[key] = int(v[1])
        row['plugged']='powered: true' in values
        row['locked']='showing=true' in values if 'showing=' in values else None
        row['awake']='mWakefulness=Awake' in values
        # ColorOS also prints historical ACQ and REL entries, including after hangup.
        row['callLock']='Companion:Call' in values
        row['lockFormat']=2
        for key,field in [('mah','UID '+tag+': '),('cpu','cpu='),('audio','audio='),('screen','screen='),('wifi','wifi='),('wake','wakelock=')]:
            v = re.search(re.escape(field)+r'([0-9.]+)',values)
            if v: row[key]=float(v[1])
    except Exception as exc:
        row['error']=type(exc).__name__
    return row

samples=out/'samples.jsonl'
if samples.exists() and samples.stat().st_size:
    previous=json.loads(samples.read_text().splitlines()[-1])['at']
    if previous>=end: sys.exit(0)
    following=start+((previous-start)//60+1)*60
    time.sleep(max(0,min(following,end)-time.time()))
with samples.open('a',buffering=1) as f:
    while True:
        i=max(0,(int(time.time())-start)//60)
        last=time.time()>=end
        row=sample(last or i%5==0)
        print(json.dumps(row),file=f)
        if last: break
        time.sleep(max(1,min(start+(i+1)*60,end)-time.time()))
