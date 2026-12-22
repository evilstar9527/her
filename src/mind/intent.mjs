import {decisionAnswers} from '../infrastructure/models/gateway.mjs'
import {redact} from '../infrastructure/util.mjs'

// This model decides who has the floor. It cannot authorize or construct actions.
const floor={
  type:'choice',
  instructions:'根据通话上下文，判断 用户 最新一句话希望 Companion 现在怎么做。区分他直接对 Companion 的要求和引用、举例、讨论别人的话。语义明显没说完、在找词时选 hold。明确要求不插话或已经处在只听模式时优先选 listen。只判断本次发言的交谈意图。',
  criteria:{
    send:'要求代为发送、回复、转发消息或邮件，通知他人，含工作任务前缀和复合操作。只查消息、写草稿、给本人回报不算。',
    delegate:'明确交代立即动手做一个新的后台工作，如检查项目日志、分析工作数据、修改代码。不含咨询、闲聊、假设、引用、回忆、提醒、手机操作和已有任务调整。',
    group:'明确要求查询、阅读、分析、汇总飞书消息、未读消息、群消息、群成员发言或建议。包括口语误识别 Studio 为工作室、会话为绘画。不含发消息、询问能力和闲聊。',
    phone:'当前明确希望 Companion 实际操作手机应用、在当前页面查找内容、打开或浏览某个 App、点外卖。刚有手机操作时，直接补充口味、预算或选择候选项也选 phone。不是询问操作方法、讨论功能、工作任务、提醒或转述。',
    cancel:'明确要求中止正在进行的手机操作，不是让 Companion 停止说话。',
    reply:'普通聊天、提问、非手机任务、邀请回应、讲述经历或讨论一个说法，期待 Companion 回应。',
    pause:'只想结束当前播报或要求安静，没有表示自己还要继续讲。下一次新的正常发言可恢复。',
    hold:'语义停在半句话，还缺关键内容，可能正在想下一句。完整的问句、简短应答、感叹、叫停、命令不选此项。',
    listen:'希望自己继续讲，让 Companion 一直听着，等明确请她回答再开口。已要求只听且还在讲述也选此项。',
    adjust:'纠正 Companion 的理解、表达方式或抱怨重复，仍期待她改变回答，不是要求沉默。',
  },
}
const follow={
  type:'choice',instructions:'是否接着通话里刚刚播报的任务结果？仅按最新发言判断，切换话题、查新消息、任务进度或停止任务选 other。',
  criteria:{discuss:'延续刚才结果追问细节、原因、含义、建议或评价，可能只说代词。',
    act:'明确要求按刚才的建议或结果动手改、处理或进一步调查。提问、引用和假设不算。',other:'无关或不确定。'}
}
const mobile={
  type:'choice',instructions:'判断最新一句是在问手机应用任务的结果或状态，还是其他话题。只看当前语义，可承接上次通话。',
  criteria:{discuss:'追问手机独立屏里正在做或做过的事情，包括询问刚才有哪些选择、进展或结果。',
    other:'其他话题、要求发起新操作、讨论工作任务或一般闲聊。'}
}
const recall={
  type:'choice',instructions:'回答最新一句是否需要检索以前的私人对话？',
  criteria:{past:'对方主动回忆过去，询问过往经历、长期偏好或共同记忆，必须查历史才能回答。',
    now:'当前对话、即时请求、纠正上一句或新的话题。默认只用刚才几轮。'},
}
const task={
  type:'choice',instructions:'已知最近有后台任务。判断最新一句是不是在接着指挥这件事。允许省略任务名，用刚才那个、那边等代词。要求助手停止后台操作选 stop，普通补充或修改细节用 add，明确打断并换方向选 redirect。让 Companion 停止说话、控制手机、停止具体服务、否定、假设、引用、请教方法、新任务、其他闲聊选 none。',
  criteria:{
    progress:'询问后台任务的进度、运行位置或结果状态。',
    stop:'要求暂停、取消原任务，暂时不用继续做。',
    redirect:'明确要求中断本轮并改变方向，或立即撤回原操作权限。',
    add:'明确给当前后台工作增加要求。',
    resume:'恢复之前停下的工作、接着上次任务继续调查。',
    none:'其他情况或不明确。'
  }
}
const target={
  type:'choice',instructions:'最新发言针对什么对象？区别叫助手暂停一件事与要求它去停止某个服务。拒绝或否定一个动作、复述别人的要求、讨论假设选 other。',
  criteria:{
    agent:'针对助手正在做或刚做过的一件事、查询过程、结果或进度。包括省略主语的改变查法、停下原任务。',
    external:'针对软件、设备、服务、进程、部署、闹钟、音乐播放等外部事物本身的操作。',
    other:'普通对话、让对方安静、否定或没关联。'
  }
}
export async function conversationIntent(context,key,detailed=false){
  if(process.env.HER_OFFLINE==='1')return null
  const state=Object.fromEntries(Object.entries(context).map(([k,v])=>[k,redact(v).slice(-500)]))
  const questions=detailed?{floor,recall,...(context.手机操作?{mobile}:{}),...(context.刚才结果?{follow}:{}),...(context.后台任务?{task,target}:{})}:{floor}
  const answers=await decisionAnswers(state,questions,{key,timeoutMs:900})
  const choice=answers?.floor?.choice
  if(!Object.hasOwn(floor.criteria,choice))return null
  if (choice==='delegate' && !(answers.floor.probabilities?.delegate>=0.90) && !/(?:帮我|请你|麻烦你|替我)(?:去|再|先)?(?:查|检查|分析|整理|改|修|部署|跑|测试|调查|核对)/.test(state['用户 最新发言'])) return detailed?{choice:'reply'}:'reply'
  const op=answers?.task
  const aimed=answers?.target?.choice==='agent' && answers.target.probabilities?.agent>=0.8
  const hint=aimed && op && op.choice!=='none' && op.probabilities?.[op.choice]>=(['stop','redirect'].includes(op.choice)?0.97:0.9) ? op.choice : null
  const ref=answers?.follow
  const phoneFollow=context.手机操作 && answers?.mobile?.choice==='discuss' && answers.mobile.probabilities?.discuss>=0.8
  return detailed?{choice,...(phoneFollow?{mobile:true}:{}),...(context.刚才结果 && ref?.probabilities?.[ref.choice]>=0.84?{follow:ref.choice}:{}),recall:answers?.recall?.choice==='past',...(hint?{task:hint}:{})}:choice
}
