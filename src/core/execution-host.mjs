import {runChat} from './daemon.mjs'
import {turnClient} from './turn-port.mjs'

// Single owner of adapters, durable state, coordination and tool handles.
process.once('disconnect',()=>process.kill(process.pid,'SIGTERM'))
await runChat([],turnClient(process))
