// Also embedded in the remote reader. Never ignore an active WAL. On macOS
// sqlite3 -readonly can return CANTOPEN after the last writer checkpoints.
import {statSync as indexStat} from 'node:fs'
import {pathToFileURL} from 'node:url'
import {execFileSync as indexExec} from 'node:child_process'
export function readIndex(db,sql,json=true){
  const read=file=>indexExec('/usr/bin/sqlite3',['-readonly','-cmd','.timeout 1200',...(json?['-json']:[]),file,sql],
    {encoding:'utf8',timeout:4500,maxBuffer:8<<20,stdio:['ignore','pipe','ignore']})
  try{return read(db)}catch(e){
    if(e.status!==14)throw e
    function stable(){
      for(const suffix of ['-wal','-journal'])if(indexStat(db+suffix,{throwIfNoEntry:false}))throw e
      const st=indexStat(db,{bigint:true})
      return [st.dev,st.ino,st.size,st.ctimeNs,st.mtimeNs].join('/')
    }
    const before=stable()
    const result=read(pathToFileURL(db).href+'?immutable=1')
    if(before!==stable())throw e
    return result
  }
}
