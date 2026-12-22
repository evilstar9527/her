import {memoryVersion} from '../infrastructure/storage/state.mjs'

export function memoryFence(){
  return ()=>memoryVersion().fence
}
