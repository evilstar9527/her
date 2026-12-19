// 失败重试按时间放弃，不按次数（2026-12-14 审查：断网时 DNS 检查说"通"，话题 示例任务 的交接摘要一晚上失败 5 次就被永久放弃）。
// 第一次失败起 48 小时内按退避一直重试，之后放弃。失败记录 { since, count, lastAt }（毫秒）；断网（e.network）不记失败，由调用方跳过。
// 退避：第 n 次失败后至少等 baseMs·2^(n-1)，最多 maxMs。
export const GIVE_UP_MS = 48 * 3600000

export const noteFailure = (f, now) => ({ since: f?.since ?? now, count: (f?.count || 0) + 1, lastAt: now })
export const nextRetryAt = (f, { baseMs, maxMs }) => (f.lastAt == null ? 0 : f.lastAt + Math.min(baseMs * 2 ** Math.max(0, (f.count || 1) - 1), maxMs))
// 放弃：下一次重试已经落在第一次失败的 48 小时之后（旧格式的记录没有 since，不算放弃）
export const exhausted = (f, o) => !!f && f.since != null && nextRetryAt(f, o) - f.since >= (o.giveUpMs ?? GIVE_UP_MS)
// 现在能不能再试：没失败过，或退避时间到了且还没放弃
export const canRetry = (f, now, o) => !f || (!exhausted(f, o) && now >= nextRetryAt(f, o))
