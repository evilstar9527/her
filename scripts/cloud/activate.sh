#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
stage=${1:?staged release directory required}
[[ "$stage" =~ ^/srv/her/rollback/continuity-[0-9]+$ ]]
cd "$stage"
(cd /srv/her/app; sha256sum --quiet -c "$stage/baseline.sha")
test -d "$stage/candidate"
(cd "$stage/candidate" && sha256sum --quiet -c "$stage/candidate.sha")
test ! -e "$stage/previous"
test -s /srv/her/.her/vault/latest.cms
python3 - <<'PY'
import sqlite3,json,time
db=sqlite3.connect('file:/srv/her/.her/storage/companion.sqlite?mode=ro',uri=True)
def get(n):return json.loads(db.execute('select data from state where name=?',(n,)).fetchone()[0])
def idle():
 from pathlib import Path
 quality=Path('/srv/her/.her/voice/quality.json')
 if quality.is_file():
  last=next((x for x in reversed(json.loads(quality.read_text())) if x['kind'] in ('callStart','callEnd')),None)
  assert not last or last['kind']=='callEnd' or time.time()-last['at']/1000>1000,'voice call active'
 c=get('chat/state.json')
 assert not any(t.get("pendingHandoff") for t in c["threads"].values())
 assert not c.get('running') and not c.get('queue')
 assert not get('voice/continuity.json').get('pending')
 assert not any(r['status'] in ['executing','reviewing','queued','running'] or r['status']=='pending' and r['tool']!='plan' for r in get('private/runtime.json'))
 assert not any(r.get('state')=='running' and (r.get('nextAt',0)<time.time()*1000+120000 or r.get('inFlight')) for r in get('private/plans.json')['rows'])
idle()
backup=sqlite3.connect('before.sqlite')
db.backup(backup)
assert backup.execute('pragma quick_check').fetchone()==('ok',)
backup.close()
idle()
print('backup verified, idle')
PY
units=(her.service her-execution.service her-memory.service her-devices.service her-edge.service)
unitdir=/etc/systemd/system
mkdir previous-units
for unit in "${units[@]}"; do
 test -s "$unit"
 if test -f "$unitdir/$unit"; then cp -p "$unitdir/$unit" previous-units/; fi
done
systemd-analyze verify "$stage"/her{,-execution,-memory,-devices,-edge}.service
# Only daemon-private modules are safe for a partial rollout.
role=$(python3 - <<'SELECT'
def hashes(f):
 return {name:h for h,name in (line.split(None,1) for line in open(f).read().splitlines())}
a,b=hashes('baseline.sha'),hashes('candidate.sha')
changed={f for f in a.keys()|b.keys() if a.get(f)!=b.get(f)}
owned={
 'conversation':['src/core/runtime.mjs','src/conversation/plans.mjs','src/conversation/phone.mjs','src/conversation/service.mjs','src/devices/client.mjs'],
 'devices':['src/devices/'+n+'.mjs' for n in ('service','observations','directory','phone')],
 'execution':['src/execution/plans.mjs','src/execution/phone.mjs','src/execution/service.mjs'],
 'memory':['src/memory/planning.mjs','src/memory/service.mjs']
}
for role,paths in owned.items():
 if changed and changed<=set(paths)&a.keys()&b.keys():
  print(role)
  with open('entries','w') as f:print(*sorted(changed),sep=chr(10),file=f)

SELECT
)
for unit in "${units[@]}"; do
 cmp -s "$unit" "previous-units/$unit" || role=''
done
function probe_services(){
 cd /srv/her/app
 sudo -u her env HOME=/srv/her HER_EDGE_DIR=/srv/her/auth /srv/her/bin/node --input-type=module - "$1" <<'JS'
import {request} from './src/infrastructure/wire.mjs'
import assert from 'node:assert/strict'
assert.equal(await request('conversation','ready',[],{ms:3000}),true)
import {existsSync} from 'node:fs'
const upgraded=process.argv[2]!=='idle'||existsSync('/etc/systemd/system/her-devices.service')
if(upgraded){
 const main=await request('conversation','status',[],{ms:3000})
 assert.equal(main.attached,true)
 if(process.argv[2]==='idle')assert.equal(main.active,false)
}
for(const role of upgraded?['execution','memory','devices']:['execution','memory']){
 const x=await request(role,'status',[],{ms:3000})
 if(process.argv[2]==='idle')
   assert.ok(!x.phone?.active&&!x.android?.steps&&!x.android?.unconfirmed&&!x.admissions&&!x.inflight&&!x.jobs&&!x.pages&&!x.planning&&!x.active&&!x.pending&&!Object.values(x.workers).some(w=>w.active||w.waiting),'busy '+role)
 else {
   assert.equal(x.protocol,1);assert.equal(x.role,role)
   if(role==='devices'||role==='execution'){
     let state=x
     for(let i=0;i<40&&!(role==='devices'?state.android?.execution:state.phone?.attached);i++){
       await new Promise(resolve=>setTimeout(resolve,250))
       state=await request(role,'status',[],{ms:3000})
     }
     assert.ok(role==='devices'?state.android?.execution:state.phone?.attached,'phone link '+role)
   }
 }
}
JS
 cd "$stage"
}
if test -f previous-units/her-execution.service; then probe_services idle; fi
if test -n "$role"; then
 mapfile -t entries < entries
 unit=her-$role.service
 if test "$role" = conversation; then unit=her.service; fi
 function stable_pids(){
   for name in "${units[@]}"; do
     if test "$name" != "$unit"; then systemctl show "$name" -p MainPID --value; fi
   done
 }
 pid=$(stable_pids)
 mkdir previous-files
 (cd /srv/her/app; cp --parents -p "${entries[@]}" "$stage/previous-files/")
 function revert_entry(){
   trap - ERR
   systemctl stop "$unit" || true
   for entry in "${entries[@]}"; do
     cp -p "$stage/previous-files/$entry" "/srv/her/app/$entry.restore"
     mv "/srv/her/app/$entry.restore" "/srv/her/app/$entry"
   done
   systemctl start "$unit"
   exit 1
 }
 trap revert_entry ERR
 systemctl stop "$unit"
 for entry in "${entries[@]}"; do mv "candidate/$entry" "/srv/her/app/$entry"; done
 systemctl start "$unit"
 for i in {1..50}; do
   if test -S "/run/her-$role/rpc"; then break; fi
   sleep .2
 done
 test "$pid" = "$(stable_pids)"
 if test "$role" = conversation; then
   for i in {1..35}; do
     code=$(curl -ks --max-time 2 -o /dev/null -w '%{http_code}' https://127.0.0.1/tasks || true)
     if test "$code" = 403; then break; fi
     sleep 1
   done
   test "$code" = 403
 fi
 cd /srv/her/app
 sha256sum --quiet -c "$stage/candidate.sha"
 probe_services verify
 trap - ERR
 echo "activated $role, other PIDs unchanged"
 exit 0
fi
function restore_previous() {
 trap - ERR
 cd "$stage"
 if test -d "$stage/previous"; then
   for unit in "${units[@]}"; do systemctl stop "$unit" || true; done
   for unit in "${units[@]}"; do
     if test -f "previous-units/$unit"; then
       cp -p "previous-units/$unit" "$unitdir/"
     elif test -f "$unitdir/$unit"; then
       mv "$unitdir/$unit" "$stage/failed-$unit"
     fi
   done
   systemctl daemon-reload
   if test -d /srv/her/app; then
     cd "$stage"
     if ! test -f previous-units/her-edge.service; then
       (cd /srv/her/app && sudo -u her env HOME=/srv/her HER_REJOIN_PHONE=1 /srv/her/bin/node --input-type=module -e "import {migrate} from './src/infrastructure/storage/state.mjs'; migrate()") || echo 'rollback checkpoint error' >&2
     fi
     mv /srv/her/app "$stage/failed"
   fi
   mv "$stage/previous" /srv/her/app
 fi
 systemctl start her
 echo rolled-back
 exit 1
}
trap restore_previous ERR
for unit in "${units[@]}"; do
 if test -f "previous-units/$unit"; then systemctl stop "$unit"; fi
done
mv /srv/her/app "$stage/previous"
mv "$stage/candidate" /srv/her/app
install -m644 "${units[@]}" "$unitdir/"
systemctl daemon-reload
(cd /srv/her/app && sudo -u her env HOME=/srv/her HER_ROUTED=1 HER_EDGE_DIR=/srv/her/auth /srv/her/bin/node --input-type=module -e "import {migrate} from './src/infrastructure/storage/state.mjs'; migrate()")
systemctl start her
for i in {1..35}; do
 status=$(curl -ks --max-time 2 -o /dev/null -w '%{http_code}' https://127.0.0.1/tasks || true)
 if test "$status" = 403 && test -S /run/her-conversation/rpc && test -S /run/her-memory/rpc && test -S /run/her-execution/rpc && test -S /run/her-devices/rpc; then break; fi
 sleep 1
done
test "$status" = 403
test -S /run/her-devices/http && test -S /run/her-conversation/http || { false; }
for unit in "${units[@]}"; do systemctl is-active --quiet "$unit"; done
probe_services verify
python3 - <<'PY'
import sqlite3,json
db=sqlite3.connect('file:/srv/her/.her/storage/companion.sqlite?mode=ro',uri=True)
db.execute("attach database 'before.sqlite' as prev")
assert db.execute('pragma main.quick_check').fetchone()==('ok',)
assert db.execute('select count(*) from main.state_parts').fetchone()[0]>0
assert not db.execute('select * from prev.journal except select * from main.journal').fetchone()
for k in ('private/memory.json','private/plans.json','voice/task-dialog.json'):
 a,b=db.execute('select a.data,b.data from main.state a join prev.state b using(name) where a.name=?',(k,)).fetchone()
 assert json.loads(a)==json.loads(b),k
print('journal preserved, memory plans and dialogs identical')
PY
cd /srv/her/app
sha256sum --quiet -c "$stage/candidate.sha"
trap - ERR
systemctl show "${units[@]}" -p Id -p ActiveState -p ActiveEnterTimestamp -p NRestarts
echo "unpaired tasks $status"
