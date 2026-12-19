// Compatibility boundary for handsets predating the v1 receipt protocol.
function legacy(message){
  const main=['主屏微信已确认分享。','已在主屏微信核对发出的消息。'].includes(message)
  const sent=main||['微信里已出现发出的消息。','微信已确认分享。','微信已确认分享给文件传输助手。'].includes(message)
  return {main,confirmed:sent,share:sent&&message.includes('分享')}
}
export function wechatReceipt(plan,raw,message){
  if(plan.app!=='微信')return {}
  if(raw===undefined)return legacy(message)
  const op=plan.wechatTarget?.viewOnly?'chat.open':plan.wechatTarget?.lookup?'contacts.search':'messages.send'
  const valid=raw?.version===1 && raw.operation===op && ['main','secondary'].includes(raw.display)
    && typeof raw.attempted==='boolean' && ['bubble','chat','share','picker','none'].includes(raw.evidence)
  const confirmed=valid && op==='messages.send' && raw.attempted && ['share','bubble'].includes(raw.evidence)
  const main=valid && raw.display==='main'
  const data={operation:op,display:plan.moved?'main':valid?raw.display:'unknown',
    evidence:valid?raw.evidence:'none',attempted:valid?raw.attempted:null,
    status:!valid?'unknown':op!=='messages.send'?(raw.evidence==='none'?'unknown':'observed'):
      confirmed?'confirmed':raw.attempted?'unknown':'not_attempted'}
  return {main,confirmed,share:confirmed&&raw.evidence==='share',data}
}

const statuses=new Set([
  '微信有同音或重名候选，请告诉我准确的微信备注或群名。','未核实微信按钮位置。',
  '微信里已有其他草稿，已保留，没有发送。','无法返回微信会话列表。','微信已离开前台，已停止，没有发送。',
  '微信已确认分享。','请解锁后再试。','目标应用正在主屏使用，已暂停。','独立屏未连接。',
  '独立屏未连接，已保留你的当前页面。','微信选择器里没有找到唯一匹配的聊天，没有发送。',
  '微信搜索没有找到唯一匹配的联系人，请核对微信备注名。','微信聊天标题或输入框没有核对通过，没有发送。',
  '没能打开微信联系人搜索，没有发送。',
  '微信已确认分享给文件传输助手。','微信里已出现发出的消息。','微信收发均已核对。','微信已发出，未看到本轮来信。','微信输入框不可用，没有发送。',
  '没找到唯一匹配的微信联系人或聊天输入框，没有发。','没能再次核对联系人和正文，没有点发送。',
  '无法核对微信页面，已停止。','已有这条测试消息，没有重复发送。','微信里已有草稿，我保留了原文，没有发。',
  '已点过发送，暂时没法核实结果，不会重复发。','页面一直在变，我没能确认结果。','购物车已有商品，已暂停。',
  '已切换应用，原页面操作已停止。','已离开目标应用。','独立屏已断开，操作停止。','手机已锁定，请解锁后继续。',
  '独立屏没有可用窗口，可能有系统弹窗或应用已退出。','独立屏窗口已变化，已暂停。','页面含敏感字段，已停止。',
  '网络有点不稳定，没能确认结果。','页面已变化，请接手。','独立屏点击被取消。','无法读取当前页面，已停止。'
])
export function checkStatus(message){
  return statuses.has(message)?message:'未验证'
}
