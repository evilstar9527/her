import { MASK, containsSecret } from '../infrastructure/util.mjs'

// Only direct, single-dish requests. This protocol has no checkout or payment action.
export function meal(text, followup=false) {
  if (typeof text!=='string' || text.length>120 || containsSecret(text) || text.includes(MASK)) return null
  const s=text.trim().replace(/^(?:助手|伙伴|Companion)[，,。\s]*/i,'').replace(/[，,。\s！!]/g,'')
  if (!s || /别|不要|不想|不用|取消|如果|假如|比如|能不能|怎么|帮我想|记住|提醒|确认执行|[？?]|工作任务|支付|付款|下单后/.test(s)) return null
  const base=s.replace(/^(?:请你|请|麻烦你)?(?:帮我|给我|替我)?/,'')
  const hasApp=/^(?:(?:打开|在|用|去|启动|进入)?美团)/.test(base)
  let rest=base.replace(/^(?:打开|在|用|去|启动|进入)?美团(?:上|里)?(?:外卖)?/,'')
  if (!hasApp && !followup && !/^(?:我要|我想|想)?(?:点|叫|订|买)(?:个|一份|一个)?外卖/.test(base) &&
      !/^(?:点|叫|订)(?:一份|一个|一杯|一碗)/.test(base)) return null
  rest=rest.replace(/^(?:我要|我想|想要|想|帮我|给我|替我)?(?:点|订|叫|买)(?:一个|个|一份)?外卖/,'')
  if (!rest) return {query:'',add:false}
  const add=/^(?:帮我|给我|再帮我|我要|我想|想|要)?(?:点|叫|订|买|来)(?:个|份|一份|一个|一碗|一杯)?/.test(rest)
  if (!add && !followup && !/^(?:我要|我想|想吃|吃|要|帮我搜|搜|找|看看|来一|帮我找)/.test(rest)) return null
  const query=rest.replace(/^(?:帮我|给我|再帮我|我要|我想|想|要)?(?:搜一下|搜索|搜|找一下|找|看看|点|叫|订|买|来|吃)?(?:个|份|一份|一个|一碗|一杯)?/,'')
    .replace(/(?:的外卖|外卖|吧)$/,'')
  if (!query || /^(?:东西|什么|吃的|饭|餐)$/.test(query)) return {query:'',add:false}
  if (!/^[\p{Script=Han}a-zA-Z0-9·]{1,22}$/u.test(query) || /送到|地址|电话|\d{6}/.test(query)) return null
  return {query,add:add && !/元|块钱|以下|以内|预算|便宜|两份|两杯|两碗|两家|加辣|不辣|去冰|少糖|或者|然后|并且|再来|随便/.test(query)}
}

// Only the user's transcript may select an app. Android resolves exact launcher labels.
export function phoneAction(text,followup=false) {
  if (typeof text!=='string' || text.length>120 || containsSecret(text) || text.includes(MASK)) return null
  const s=text.trim().replace(/^(?:助手|伙伴|Companion)[，,。\s]*/i,'')
    .replace(/^(?:请你|请|麻烦你)?(?:帮我|给我|替我)?/,'').replace(/[。！!]+$/,'').trim()
  if (!s || /别|不要|不想|不用|取消|如果|假如|比如|[？?]|支付|付款|密码|验证码|然后|并且/.test(s)) return null
  const command=s.replace(/^(?:帮我|给我|替我)[，,。\s]*/,'')
    .replace(/^(打开|启动|进入)(?:一下|下)[，,。\s]*/,'$1')
    .replace(/^把(.+?)(?:给我)?打开(?:一下)?$/,'打开$1')
    .replace(/(?:好不好|可以吗|吧)$/,'')
  const mealRequest=meal(command)
  if (mealRequest && !/^(打开|启动|进入)美团$/.test(command)) return {kind:'meal',...mealRequest}
  const m=command.match(/^(打开|启动|进入|在|用|去)\s*([\p{L}\d .·+_-]{1,32}?)(?:(?:上|里)?[，,。\s]*(?:帮我)?(?:搜索一下|搜一下|搜索|搜)\s*(.{1,60}))?$/u)
  if (m && (m[3] || /^(打开|启动|进入)$/.test(m[1]))) {
    const app=m[2].trim(), query=(m[3]||'').trim()
    if(!app || /[，,。]|\d{7}/.test(query)) return null
    return {kind:query?'search':'open',app,query}
  }
  if(followup && /^(?:我想吃|想吃|来一|我要吃)/.test(s)){
    const dish=meal(text,true)
    if(dish?.query)return {kind:'meal',...dish}
  }
  return null
}
