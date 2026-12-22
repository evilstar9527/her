// Companion 的卡片头像：从 brain/companion/portrait.png 裁正方形、缩到 ~256px（macOS 自带 sips，零依赖），
// 用机器人上传图片接口（im/v1/images，image_type=message）换 image_key，按"源文件 sha256 + 裁剪参数"缓存在 ~/.her/companion/portrait.json，
// 肖像换了才重传。任何失败都返回 null（卡片照发，只是没有头像），不抛错。
// 上传失败、或飞书拒绝了缓存的 image_key（feishu.mjs 的 withIconFallback 确认后回调这里）：在缓存里记 failedAt，冷却 1 小时内不带头像、不重传；
// 冷却写在磁盘上，tick 每次起新进程也不会每张卡片都先失败一次。
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { config, BRAIN } from '../../infrastructure/config.mjs'
import { uploadImage, setIconRejectedHandler } from './feishu.mjs'
import { run, readJSON, writeFileAtomic, log } from '../../infrastructure/util.mjs'
import { COMPANION_DIR } from '../../core/settings.mjs'
import { portraitFile } from '../../mind/persona.mjs'

export const PORTRAIT_CACHE = path.join(COMPANION_DIR, 'portrait.json')
const SIPS = '/usr/bin/sips'
export const COOLDOWN_MS = 3600000

// 纯函数：按比例算裁剪框（夹在图内）
export function cropBox(w, h, a = config.companion.avatar) {
  const size = Math.max(1, Math.min(Math.round(w * a.size), w, h))
  const left = Math.max(0, Math.min(Math.round(w * a.x), w - size))
  const top = Math.max(0, Math.min(Math.round(h * a.y), h - size))
  return { size, top, left }
}

export async function makeAvatar(src, out, a = config.companion.avatar) {
  if(process.platform!=='darwin'){
    const {stdout}=await run('ffprobe',['-v','error','-select_streams','v:0','-show_entries','stream=width,height','-of','json',src],{timeout:10000})
    const {width,height}=JSON.parse(stdout).streams[0]
    const {size,top,left}=cropBox(width,height,a)
    const px=Number(a.px)||256
    fs.mkdirSync(path.dirname(out),{recursive:true})
    await run(config.companion.voice.ffmpeg,['-nostdin','-v','error','-y','-i',src,'-frames:v','1','-vf',`crop=${size}:${size}:${left}:${top},scale=${px}:${px}`,out],{timeout:30000})
    return out
  }
  const { stdout } = await run(SIPS, ['-g', 'pixelWidth', '-g', 'pixelHeight', src], { timeout: 30000 })
  const w = Number(stdout.match(/pixelWidth:\s*(\d+)/)?.[1])
  const h = Number(stdout.match(/pixelHeight:\s*(\d+)/)?.[1])
  if (!w || !h) throw new Error(`sips 读不出尺寸：${src}`)
  const { size, top, left } = cropBox(w, h, a)
  fs.mkdirSync(path.dirname(out), { recursive: true })
  const mid = `${out}.crop.png`
  await run(SIPS, ['-c', String(size), String(size), '--cropOffset', String(top), String(left), src, '--out', mid], { timeout: 30000 })
  await run(SIPS, ['-Z', String(a.px || 256), mid, '--out', out], { timeout: 30000 })
  try { fs.unlinkSync(mid) } catch {}
  return out
}

let memo = null // 进程内：同一份源文件 1 分钟内不重复算 sha
const coolingDown = (c, now) => c?.failedAt && now - c.failedAt < COOLDOWN_MS

// 飞书拒了这个 image_key：缓存作废并冷却（下次冷却过后重新上传）
export function markIconRejected(key, { cacheFile = PORTRAIT_CACHE, now = Date.now() } = {}) {
  memo = null
  const c = readJSON(cacheFile, null)
  if (!c || (c.imageKey && c.imageKey !== key)) return false // 已经换了新 key
  writeFileAtomic(cacheFile, JSON.stringify({ ...c, imageKey: null, rejectedKey: key, failedAt: now, error: '飞书拒绝了这个 image_key' }, null, 2) + '\n')
  log('Companion 头像的 image_key 被飞书拒绝：缓存作废，1 小时后重新上传')
  return true
}
setIconRejectedHandler((key) => markIconRejected(key))

export async function portraitKey({ file = portraitFile(BRAIN), cacheFile = PORTRAIT_CACHE, upload = uploadImage, avatar = makeAvatar, crop = config.companion.avatar, enabled = config.companion.enabled, now = Date.now() } = {}) {
  if (!enabled) return null
  try {
    const buf = fs.readFileSync(file)
    const sha = crypto.createHash('sha256').update(buf).update(JSON.stringify(crop)).digest('hex')
    if (memo?.cacheFile === cacheFile && memo.sha === sha && now - memo.at < 60000) return memo.key
    const cached = readJSON(cacheFile, null)
    if (cached?.sha256 === sha && cached.imageKey) { memo = { cacheFile, sha, key: cached.imageKey, at: now }; return cached.imageKey }
    if (coolingDown(cached, now)) return null
    let img = buf
    try { img = fs.readFileSync(await avatar(file, path.join(path.dirname(cacheFile), 'avatar.png'), crop)) } catch (e) { log(`Companion 头像裁剪失败，改传原图：${e.message}`) }
    let key
    try {
      key = await upload(img, 'companion-avatar.png')
      if (!key) throw new Error('上传没有返回 image_key')
    } catch (e) {
      writeFileAtomic(cacheFile, JSON.stringify({ sha256: sha, imageKey: null, failedAt: now, error: String(e.message).slice(0, 200) }, null, 2) + '\n')
      throw new Error(`上传失败（1 小时内不再重试）：${e.message}`)
    }
    writeFileAtomic(cacheFile, JSON.stringify({ sha256: sha, imageKey: key, source: file, uploadedAt: new Date(now).toISOString(), bytes: img.length }, null, 2) + '\n')
    memo = { cacheFile, sha, key, at: now }
    log(`Companion 头像已上传（${img.length} 字节）`)
    return key
  } catch (e) {
    log(`Companion 头像不可用（卡片照发，不带头像）：${e.message}`)
    return null
  }
}
