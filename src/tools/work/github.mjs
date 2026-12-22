// Example-Org 代码库活动：时间窗内合入的 PR（GraphQL search）+ 直接推到默认分支的提交（GraphQL history）。
import {request,split} from '../../infrastructure/wire.mjs'
import path from 'node:path'
import {readFileSync} from 'node:fs'
import {sshPath,sshArgs} from './remote.mjs'
import { config } from '../../infrastructure/config.mjs'
import { run, isoLocal, clip, mapLimit, log, redact } from '../../infrastructure/util.mjs'

const ORG = config.github.org

// Only code-defined read operations below use this adapter. Credentials stay
// on the configured work node. Paths and PR arguments are stdin data.
async function githubRead(args,opts){
  const dir=process.env.HER_EDGE_DIR
  if(!dir)return run('gh',args,opts)
  if(process.env.HER_OFFLINE==='1')throw Error('offline')
  if(split||process.env.HER_SERVICE_ROLE==='execution')
    return request('devices','github',[args,opts.timeout],{ms:opts.timeout+2000})
  const {gatewaySSH}=await import('../../core/nodes/gateway-ssh.mjs')
  return readOnNode(gatewaySSH(dir),args,opts)
}

// Limit the RPC to the same fixed read templates used by the local client.
export function githubQuery(gateway,[args,timeout],{signal}){
  if(!Array.isArray(args)||!args.every(x=>typeof x==='string')||![20000,120000].includes(timeout))throw Error('denied')
  const same=expected=>JSON.stringify(args)===JSON.stringify(expected)
  const [cmd,sub,arg,flag,repo]=args
  if(cmd==='api'&&sub==='graphql'){
    if(arg!=='-f'||!Object.values(queries).some(q=>flag==='query='+q)||(args.length-4)%2)throw Error('denied')
    for(let i=4;i<args.length;i+=2)
      if(!['-F','-f'].includes(args[i])||!/^(q|url|owner|name|since|until|after)=/.test(args[i+1]))throw Error('denied')
  }else if(!(
    same(['repo','list',ORG,'--limit','200','--json','name,isArchived,defaultBranchRef,pushedAt'])||
    same(['pr','view',arg,'--repo',repo,'--json','state'])&&/^\d+$/.test(arg)&&repo.toLowerCase().startsWith(ORG.toLowerCase()+'/')&&/^[\w.-]+\/[\w.-]+$/.test(repo)||
    same(['api',sub,'--paginate','--jq','.[].filename'])&&sub.startsWith('repos/'+ORG+'/')&&/^repos\/[\w.-]+\/[\w.-]+\/pulls\/\d+\/files$/.test(sub)
  ))throw Error('denied')
  return readOnNode(gateway,args,{timeout,signal})
}
async function readOnNode(gateway,args,opts){
  const dir=process.env.HER_EDGE_DIR
  const {device}=JSON.parse(readFileSync(path.join(dir,'github-node.json'),'utf8'))
  const machine=await gateway.prepare(device)
  const code='const cp=require("node:child_process");const argv=JSON.parse(require("node:fs").readFileSync(0,"utf8"));process.exitCode=cp.spawnSync("gh",argv,{stdio:["ignore","inherit","ignore"],timeout:110000}).status??1'
  return run('/usr/bin/ssh',[...sshArgs(machine),sshPath+"node -e '"+code+"'"],{...opts,input:JSON.stringify(args)})
}
export async function prState(repo,number){
  if(!/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repo)||!/^\d+$/.test(number))throw Error('invalid PR')
  if(process.env.HER_EDGE_DIR&&repo.split('/')[0].toLowerCase()!==ORG.toLowerCase())throw Error('workspace mismatch')
  return (await gh(['pr','view',number,'--repo',repo,'--json','state'],{timeout:20000})).state
}
async function gh(args, opts) {
  const { stdout } = await githubRead(args, { timeout: 120000, ...opts })
  return JSON.parse(stdout)
}

async function graphql(query, vars) {
  const args = ['api', 'graphql', '-f', `query=${query}`]
  for (const [k, v] of Object.entries(vars)) if (v != null) args.push(typeof v === 'number' ? '-F' : '-f', `${k}=${v}`)
  const j = await gh(args)
  if (j.errors?.length) throw new Error(`GitHub GraphQL 错误：${clip(JSON.stringify(j.errors), 400)}`)
  return j.data
}

const PR_FIELDS = `number title url body state createdAt mergedAt additions deletions changedFiles baseRefName isDraft
  author { login } repository { name } mergeCommit { oid }
  files(first: 100) { nodes { path } }
  reviews(first: 100) { nodes { author { login } state submittedAt } }`

const queries={
  search:`query($q: String!, $after: String) { search(query: $q, type: ISSUE, first: 50, after: $after) {
    issueCount pageInfo { hasNextPage endCursor } nodes { ... on PullRequest { ${PR_FIELDS} } } } }`,
  url:`query($url: URI!) { resource(url: $url) { ... on PullRequest { ${PR_FIELDS} } } }`,
  branch:`query($owner: String!, $name: String!, $since: GitTimestamp!, $until: GitTimestamp!, $after: String) {
    repository(owner: $owner, name: $name) { defaultBranchRef { target { ... on Commit {
      history(since: $since, until: $until, first: 100, after: $after) { pageInfo { hasNextPage endCursor }
        nodes { oid messageHeadline committedDate url additions deletions author { name user { login } }
          associatedPullRequests(first: 3) { nodes { number merged } } } } } } } } }`
}

export function normalizePR(n) {
  return {
    repo: n.repository.name, number: n.number, title: redact(n.title), url: n.url,
    body: redact(clip((n.body || '').replace(/<!--[\s\S]*?-->/g, '').trim(), 1500)),
    author: n.author?.login || 'ghost', state: n.state, isDraft: n.isDraft,
    createdAt: n.createdAt, mergedAt: n.mergedAt, base: n.baseRefName,
    additions: n.additions, deletions: n.deletions, changedFiles: n.changedFiles,
    files: (n.files?.nodes || []).map((f) => f.path),
    mergeCommit: n.mergeCommit?.oid || null,
    reviewers: [...new Set((n.reviews?.nodes || []).map((r) => r.author?.login).filter(Boolean))],
    reviews: (n.reviews?.nodes || []).map((r) => ({ by: r.author?.login, state: r.state, at: r.submittedAt })),
  }
}

// GitHub search 最多返回 1000 条；拿不全时在结果上标 truncated 并记日志
export async function searchPRs(q, { max = 1000 } = {}) {
  const query = queries.search
  const out = []
  let after = null
  let total = 0
  do {
    const { search } = await graphql(query, { q, after })
    total = search.issueCount
    out.push(...search.nodes.filter((n) => n.number).map(normalizePR))
    after = search.pageInfo.hasNextPage ? search.pageInfo.endCursor : null
  } while (after && out.length < max)
  if (total > out.length) { out.truncated = true; log(`GitHub 搜索结果不全：${q} 共 ${total} 条，只拿到 ${out.length}`) }
  return out
}

// GraphQL 只取前 100 个文件；大 PR（风险往往最高）用 REST 分页补齐
export async function completeFiles(prs) {
  const big = prs.filter((p) => p.changedFiles > p.files.length)
  await mapLimit(big, 4, async (p) => {
    try {
      const { stdout } = await githubRead(['api', `repos/${ORG}/${p.repo}/pulls/${p.number}/files`, '--paginate', '--jq', '.[].filename'], { timeout: 120000 })
      p.files = stdout.split('\n').filter(Boolean)
    } catch (e) {
      p.filesIncomplete = true
      log(`补齐 ${p.repo}#${p.number} 文件列表失败：${e.message}`)
    }
  })
  return prs
}

// 按 URL 拉 PR 详情（会话里提到、但不在我当天 PR 列表里的）
export async function prsByUrl(urls) {
  const query = queries.url
  const out = await mapLimit([...new Set(urls)], 4, async (url) => {
    try { const d = await graphql(query, { url }); return d.resource?.number ? normalizePR(d.resource) : null } catch (e) { log(`拉取 ${url} 失败：${e.message}`); return null }
  })
  return out.filter(Boolean)
}

const range = (from, to) => `${isoLocal(from)}..${isoLocal(new Date(to.getTime() - 1000))}`

export const mergedPRs = (from, to) => searchPRs(`org:${ORG} is:pr is:merged merged:${range(from, to)}`)

export async function activeRepos(from) {
  const repos = await gh(['repo', 'list', ORG, '--limit', '200', '--json', 'name,isArchived,defaultBranchRef,pushedAt'])
  return repos.filter((r) => !r.isArchived && r.defaultBranchRef?.name && new Date(r.pushedAt) >= from)
    .map((r) => ({ name: r.name, branch: r.defaultBranchRef.name }))
}

export async function branchCommits(repo, from, to) {
  const query = queries.branch
  const out = []
  let after = null
  for (let page = 0; page < 5; page++) {
    const data = await graphql(query, { owner: ORG, name: repo, since: from.toISOString(), until: to.toISOString(), after })
    const h = data.repository?.defaultBranchRef?.target?.history
    if (!h) break
    out.push(...h.nodes.map((c) => ({
      repo, sha: c.oid, headline: c.messageHeadline, date: c.committedDate, url: c.url,
      additions: c.additions, deletions: c.deletions,
      author: c.author?.user?.login || c.author?.name || '?',
      prNumbers: c.associatedPullRequests.nodes.filter((p) => p.merged).map((p) => p.number),
    })))
    if (!h.pageInfo.hasNextPage) break
    after = h.pageInfo.endCursor
  }
  return out
}

// 只留"直接推到默认分支"的提交：去掉属于合入 PR 的（关联 PR、merge commit、squash 标题里的 (#N)、Merge pull request #N）
const PR_REF_RE = /\(#(\d+)\)\s*$|^Merge pull request #(\d+)/
export function directCommits(commits, prs) {
  const mergeShas = new Set(prs.map((p) => p.mergeCommit).filter(Boolean))
  return commits.filter((c) => !c.prNumbers?.length && !mergeShas.has(c.sha) && !PR_REF_RE.test(c.headline))
}

const ignoreRe = new RegExp(config.repoDigest.ignoreFiles)
export const isIgnoredFile = (f) => ignoreRe.test(f)

// 某个 PR 碰到了"我最近改过的文件"：same=同一文件（触发候选），near=同目录（只作补充说明）。公共/生成文件不算
export function touchesMine(pr, myFiles) {
  const mine = myFiles.get(pr.repo)
  if (!mine?.size) return { same: [], near: [] }
  const dirs = new Set([...mine].filter((f) => !isIgnoredFile(f)).map((f) => path.posix.dirname(f)).filter((d) => d !== '.'))
  const files = pr.files.filter((f) => !isIgnoredFile(f))
  const same = files.filter((f) => mine.has(f))
  const near = files.filter((f) => !mine.has(f) && dirs.has(path.posix.dirname(f)))
  return { same, near }
}

// 改表结构/migration/配置/公共接口/CI 等高风险文件（公共/生成文件不算）
const RISK_RULES = [
  ['migration/表结构', /(^|\/)(migrations?|alembic|schema)(\/|\.|$)|\.sql$/i],
  ['CI', /^\.github\/|(^|\/)(\.gitlab-ci|Jenkinsfile|\.circleci)/i],
  ['配置/部署', /(^|\/)(config|configs|settings)(\/|\.)|(^|\/)(docker-compose[^/]*|Dockerfile[^/]*|compose[^/]*\.ya?ml)$|\.env(\.|$)|(^|\/)(k8s|helm|deploy|infra)\//i],
  ['公共接口', /(^|\/)(api|openapi|proto|schemas?|routes?|routers?)(\/|\.)|\.proto$|openapi\.(ya?ml|json)$/i],
  ['依赖', /(^|\/)(package\.json|requirements[^/]*\.txt|pyproject\.toml|go\.mod|Podfile|build\.gradle(\.kts)?)$/i],
]
export function riskFlags(pr) {
  const files = pr.files.filter((f) => !isIgnoredFile(f))
  return RISK_RULES.filter(([, re]) => files.some((f) => re.test(f))).map(([name]) => name)
}

// "需要我注意的"候选（纯函数）：别人的 PR，与我文件精确重合或有风险类别；按重合数、风险数排序，取前 max 个
export function attentionCandidates(prs, myFiles, { me, max = 5 } = {}) {
  return prs.filter((p) => p.author !== me)
    .map((p) => ({ p, ...touchesMine(p, myFiles), risk: riskFlags(p) }))
    .filter((a) => a.same.length || a.risk.length)
    .sort((a, b) => b.same.length - a.same.length || b.risk.length - a.risk.length || (b.p.additions + b.p.deletions) - (a.p.additions + a.p.deletions))
    .slice(0, max)
}

export async function myRecentFiles(to, days = config.github.myFilesDays) {
  const from = new Date(to.getTime() - days * 86400000)
  const prs = await completeFiles(await searchPRs(`org:${ORG} is:pr is:merged author:${config.github.login} merged:${range(from, to)}`))
  const map = new Map()
  for (const p of prs) for (const f of p.files) (map.get(p.repo) || map.set(p.repo, new Set()).get(p.repo)).add(f)
  return map
}

// 时间窗内的代码库活动，按仓库分组
export async function repoActivity(from, to) {
  const [repos, prs] = await Promise.all([activeRepos(from), mergedPRs(from, to).then(completeFiles)])
  const commitsByRepo = await mapLimit(repos, 4, (r) => branchCommits(r.name, from, to).catch((e) => { log(`commits ${r.name} 失败：${e.message}`); return [] }))
  const byRepo = new Map()
  const get = (name) => byRepo.get(name) || byRepo.set(name, { name, prs: [], commits: [] }).get(name)
  for (const p of prs) get(p.repo).prs.push(p)
  repos.forEach((r, i) => {
    const direct = directCommits(commitsByRepo[i], prs.filter((p) => p.repo === r.name))
    if (direct.length) get(r.name).commits.push(...direct)
  })
  log(`github ${isoLocal(from)}..${isoLocal(to)}: ${repos.length} 个活跃仓库，${prs.length} 个合入 PR`)
  const out = [...byRepo.values()].sort((a, b) => b.prs.length + b.commits.length - (a.prs.length + a.commits.length))
  out.truncated = !!prs.truncated
  return out
}

// 我某天创建 / 合入 / 评审过的 PR
export async function myPRsOn(from, to) {
  const me = config.github.login
  const r = range(from, to)
  const [created, merged, reviewed] = await Promise.all([
    searchPRs(`org:${ORG} is:pr author:${me} created:${r}`),
    searchPRs(`org:${ORG} is:pr author:${me} merged:${r}`),
    searchPRs(`org:${ORG} is:pr reviewed-by:${me} -author:${me} updated:${r}`),
  ])
  const map = new Map()
  const add = (list, role) => list.forEach((p) => { const k = p.url; (map.get(k) || map.set(k, { ...p, roles: [] }).get(k)).roles.push(role) })
  add(created, '创建')
  add(merged, '合入')
  add(reviewed.filter((p) => p.reviews.some((v) => v.by === me && v.at && new Date(v.at) >= from && new Date(v.at) < to)), '评审')
  return [...map.values()]
}
