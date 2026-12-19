import {mobileRoute} from '../../infrastructure/models/gateway.mjs'
import {decisionInput} from './decision.mjs'

// Each provider authenticates separately. Retry inference, never execution.
// A valid stop or an action rejected by the controller must not trigger fallback.
export function mobileModel(deps={}){
  return async function decide(instructions,data,image){
    if(data.nodes){
      data=decisionInput(data)
      instructions+=' allowed 只含动作和控件编号。导航时可以返回 expected 字段，描述下一页预计出现的一小段可见文字。transition 描述上次页面变化，不能当作完成证明。'
    }
    const text=JSON.stringify(data)
    const content=image?[
      {type:'image_url',image_url:{url:'data:image/jpeg;base64,'+image}},
      {type:'text',text}
    ]:text
    const options={temperature:0,max_tokens:deps.maxTokens??180,
      response_format:{type:'json_object'},messages:[{role:'system',content:instructions},{role:'user',content}]}
    return mobileRoute(options,deps)
  }
}
