// Scope suggestions by the planner's intent. No preset action sequence.
// Without a semantic scope the legacy caller can only reuse a route
// learned for the same explicitly named navigation targets.
export function navigationSkill(goal,semantic,targets=[]){
  if(semantic){
    const kind=typeof semantic.routine==='string' && /^[a-zA-Z0-9_-]{1,48}$/.test(semantic.routine)
      ? semantic.routine : semantic.search?'search':undefined
    if(kind)return {key:kind+'/',allows:label=>!!label}
    return
  }
  if(!goal || /不|别|取消|如果|发送|支付|提交|加购|结算|下单|转账|删除|登录|授权/.test(goal))return
  if(/搜|查找/.test(goal))return {key:'search/',allows:label=>label==='搜索入口'}
  if(targets.length)return {key:'explicit/'+targets.join(','),allows:label=>!!label}
}
