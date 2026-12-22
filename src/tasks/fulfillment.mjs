// One interpretation of a goal across planning, execution and acceptance.
// Preferences are negotiable. Evidence and authority are independent checks.
export const fulfillment=`从本人原话和最新纠正判断真正要解决的问题。区分必须满足的边界与可权衡的偏好。日常挑选的规格、数量、距离等可以是期望值，结合用途判断，不能仅凭有数字就当成精确门槛，也不要设统一误差比例。先找理想匹配；没有时在已核实的候选中比较最合适的替代，说明实际值、与期望的差别和理由。只读查找或推荐只要满足核心目的且如实说明可接受的差异就能完成，不为小差异无休止重试。没有合适的就说明缺口，不能编造或假称完全符合。严格规格、明确上下限、排除项、安全条件、身份、收件人、消息原文、授权及禁止事项不可放宽。替代建议不授权执行涉及费用、对外发送或其他写入的替代操作；必须核对本次授权与实际回执。`

export const preferences=values=>Array.isArray(values)?values.filter(v=>typeof v==='string'&&v.trim())
  .slice(0,5).map(v=>v.trim().slice(0,100)):[]
