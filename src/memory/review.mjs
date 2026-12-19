// 每天早上（todo 之后）：brain/inbox 待合入条目的编号卡片。回复「合 1 3」/「丢 2」/「全合」/「全丢」由 her chat 处理（见 src/memory/inbox.mjs）
import { dailyReview } from './inbox.mjs'

export async function run({ now }) {
  return dailyReview({ now })
}
