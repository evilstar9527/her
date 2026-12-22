// Only a failure before the socket submitted the frame proves non-delivery.
export function failedDelivery(error){
  if(error?.submitted===false)return {reason:'service',delivery:'rejected',receipt:'设备服务暂不可用，未发送，请恢复后手动重试。'}
  return {reason:'service',delivery:'unknown',receipt:'送达待核实，请查看原会话，不重复发送。'}
}
