import { appendFile, readFile, writeFile, mkdir, rename, copyFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { ACTIONS, FILE_TOOLS, EMPTY, compileRule, mergeRules, primaryArgOf, normPath, matchPathPattern, candidateArgs, matchRule, evaluate } from './match.js'

export const name = 'permissions-engine'
export const inject = ['webServer']

const DEFAULT_HARD = [
  'write(.ssh)', 'edit(.ssh)', 'write(.aws)', 'edit(.aws)',
  'write(.gnupg)', 'edit(.gnupg)', 'write(appdata)', 'edit(appdata)',
  'write(*.pem)', 'edit(*.pem)', 'write(*.key)', 'edit(*.key)',
  'write(*.env)', 'edit(*.env)', 'write(*.htpasswd)', 'edit(*.htpasswd)',
  // 全盘扫描：命令里出现 find / grep 递归到绝对路径或家目录即拒绝（hard 不可豁免）。
  // 命令按 shell 分隔符（&& || ; |）切段后再做前缀匹配，
  // 所以 "cd /tmp && find /" 这类复合命令同样命中；项目内的相对路径（find . / grep -r src）不受影响。
  'bash(find /)', 'bash(find ~)',
  // grep 的形态是 `grep [选项] <pattern> <路径>`，pattern 夹在中间，所以用 * 跳过它。
  'bash(grep -r * /)', 'bash(grep -R * /)',
  'bash(grep -rn * /)', 'bash(grep -Rr * /)', 'bash(grep -rl * /)',
  'bash(grep --recursive * /)',
  'bash(grep -r * ~)', 'bash(grep -R * ~)',
  // 内置工具的绝对路径搜索（glob/grep 的 path 参与匹配）
  'grep(/)', 'glob(/)',
]
const DEFAULT_DENY = [
  'pwsh(rm -rf *)',
  // macOS/Linux 的 shell 工具是 bash，上游默认只写了 pwsh —— 这两个平台的危险删除
  // 因此完全没防护。补上同一类命令的 bash 等价写法；只拦绝对路径与家目录，
  // 项目内的 rm -rf node_modules 之类不受影响（需要全禁可自行加 bash(rm -rf *)）。
  'bash(rm -rf /)', 'bash(rm -rf ~)',
  'bash(rm -fr /)', 'bash(rm -fr ~)',
  'bash(rm -r -f /)', 'bash(rm -f -r /)',
  'bash(rm --recursive --force /)',
  'bash(sudo rm -rf /)', 'bash(sudo rm -rf ~)',
]
const DEFAULT_ASK = ['pwsh', 'edit', 'write']
const DEFAULT_ALLOW = ['read', 'glob', 'grep', 'web_search']

// ---------- 规则编译/合并（前缀语义 + 通配符） ----------
function sourceLabel(source) {
  return source === 'global' ? 'global' : source.slice(0, 3) === 'ws:' ? 'workspace ' + source.slice(3) : source
}

// ---------- 规则状态约定 ----------
// 停用的规则以 '!' 前缀存在数组里（如 "!pwsh"）：compileRule 的语法正则不认 '!'，
// 因此引擎天然跳过它们，旧版插件也把它们当非法规则静默忽略——向后兼容且语义正确。
const DISABLED_PREFIX = '!'
const isDisabledRule = (raw) => typeof raw === 'string' && raw.trim().startsWith(DISABLED_PREFIX)
const activeRules = (list) => (Array.isArray(list) ? list.filter((raw) => !isDisabledRule(raw)) : [])

// ---------- 模型可见的规则摘要（systemPrompt 段） ----------
function summaryText(current) {
  if (!current || !current.enabled) return ''
  const parts = []
  const push = (label, list) => {
    const active = activeRules(list)
    if (active.length === 0) return
    parts.push(label + ': ' + active.slice(0, 8).join('; ') + (active.length > 8 ? '; …' : ''))
  }
  push('Hard', current.hard)
  push('Deny', current.deny)
  push('Ask', current.ask)
  push('Allow', current.allow)
  const ws = current.workspaces || {}
  for (const id of Object.keys(ws).slice(0, 3)) {
    const w = ws[id] || EMPTY
    push('Hard(ws:' + id + ')', w.hard)
    push('Deny(ws:' + id + ')', w.deny)
    push('Allow(ws:' + id + ')', w.allow)
  }
  if (parts.length === 0) return ''
  return '[active-permission-rules]\n' + parts.join('\n') + '\n优先级: hard > deny > ask > allow；hard 高于 full access，被拒的调用请勿重试。'
}

// 审批问询的双语文案：0.2.x 的 PreToolDecision.ask 与 ApprovalRequest 都支持
// displayReason（仅展示、不入审计）。reason 仍是单语（模型侧读），displayReason 给 UI。
function askTexts(rule) {
  const scope = sourceLabel(rule.source)
  return {
    en: 'Permission rule requires confirmation [' + scope + ' · ask]: ' + rule.raw,
    zh: '权限规则要求确认 [' + scope + ' · ask]: ' + rule.raw,
  }
}

// 校验 POST /api/dperm/rules 的请求体。返回错误描述字符串，合法时返回 undefined。
// 旧实现只检查"是个对象"：传 {"hard":"abc"} 会被原样存盘，之后 mergeRules 去遍历字符串
// 的每个字符，静默产出零可用规则。
function validateSection(section) {
  if (section === null || typeof section !== 'object' || Array.isArray(section)) return 'body must be a JSON object'
  if (section.enabled !== undefined && typeof section.enabled !== 'boolean') return 'enabled must be a boolean'
  const ruleKeys = ['hard', 'deny', 'ask', 'allow']
  for (const k of ruleKeys) {
    const v = section[k]
    if (v === undefined) continue
    if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) return k + ' must be an array of strings'
  }
  const ws = section.workspaces
  if (ws !== undefined) {
    if (ws === null || typeof ws !== 'object' || Array.isArray(ws)) return 'workspaces must be an object'
    for (const id of Object.keys(ws)) {
      const set = ws[id]
      if (set === null || typeof set !== 'object' || Array.isArray(set)) return 'workspaces.' + id + ' must be an object'
      for (const k of ruleKeys) {
        const v = set[k]
        if (v === undefined) continue
        if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) return 'workspaces.' + id + '.' + k + ' must be an array of strings'
      }
    }
  }
  return undefined
}

export function apply(ctx) {
  // ---------- 自管 JSON 持久化（替代 settings 命名空间，兼容 0.1.7 的 settings 重构） ----------
  // dsh ≥ 0.1.7-alpha.1 移除了 ctx.settings.register（SettingsForms 重构）；
  // 改为自管 JSON 文件，读写路径与旧 settings.yaml 中的规则互不冲突。
  // 迁移：首次运行时若 settings.yaml 有 dsh-permissions 段则一次性导入。
  const dshHome = process.env.DSH_HOME || path.join(homedir(), '.dsh')
  const stateFile = path.join(dshHome, 'dsh-permissions-state.json')
  const defaultState = () => ({
    enabled: true,
    hard: DEFAULT_HARD.slice(),
    deny: DEFAULT_DENY.slice(),
    ask: DEFAULT_ASK.slice(),
    allow: DEFAULT_ALLOW.slice(),
    workspaces: {},
  })
  let current = defaultState()
  let stateLoaded = false
  const loadState = async () => {
    if (stateLoaded) return
    stateLoaded = true
    try {
      const text = await readFile(stateFile, 'utf8')
      const parsed = JSON.parse(text)
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        // 合并到默认值之上：旧版/残缺文件缺少的字段自动补默认，而不是变成 undefined
        current = Object.assign(defaultState(), parsed)
      }
    } catch (e) {
      // 首次运行：尝试从旧 settings.yaml 迁移
      try {
        const yamlPath = path.join(dshHome, 'settings.yaml')
        const yaml = await readFile(yamlPath, 'utf8')
        const m = yaml.match(/dsh-permissions:\n((?:[ \t]+.*\n?)*)/)
        if (m) {
          // 极简 YAML 解析（只处理我们自己的扁平结构）
          const section = m[1]
          const parseList = (key) => {
            const km = section.match(new RegExp('[ \\t]+' + key + ':(?:\\n[ \\t]+- ([^\\n]*))+'))
            if (!km) return undefined
            return km[0].split('\n').filter((l) => l.trim().startsWith('- ')).map((l) => l.trim().slice(2).trim())
          }
          const en = section.match(/[ \t]+enabled: (\S+)/)
          const migrated = {}
          if (en) migrated.enabled = en[1] === 'true'
          for (const k of ['hard', 'deny', 'ask', 'allow']) {
            const list = parseList(k)
            if (list !== undefined) migrated[k] = list
          }
          if (Object.keys(migrated).length > 0) {
            current = Object.assign({}, current, migrated)
            await mkdir(path.dirname(stateFile), { recursive: true })
            await writeFile(stateFile, JSON.stringify(current, null, 2) + '\n', 'utf8')
          }
        }
      } catch (e2) { /* 无旧配置 */ }
    }
  }
  // 缓存与修订号声明在 saveState 之前（loadState 的异步回调可能在声明之后才执行，
  // 但安全起见把声明放最前，避免 TDZ 问题）
  let rulesRev = 0
  let saveChain = Promise.resolve()
  let saveSeq = 0
  const wsCache = new Map()
  const mergedCache = new Map()
  const saveState = async (next) => {
    current = next
    rulesRev += 1
    wsCache.clear()
    mergedCache.clear()
    // 串行化 + 唯一临时名：两个标签页同时保存时不会互相截断同一个 .tmp，
    // 也不会因为 rename 顺序错乱而留下半新半旧的文件。
    const snapshot = JSON.stringify(current, null, 2) + '\n'
    saveChain = saveChain.then(async () => {
      try {
        await mkdir(path.dirname(stateFile), { recursive: true })
        // 原子写：先写唯一 .tmp，把旧文件备份为 .bak，再 rename 覆盖（同卷 rename 为原子替换）。
        // 避免写到一半崩溃留下截断 JSON → 下次启动被当成"首次运行"静默丢光规则。
        const tmp = stateFile + '.tmp.' + process.pid + '.' + (saveSeq += 1)
        await writeFile(tmp, snapshot, 'utf8')
        try { await copyFile(stateFile, stateFile + '.bak') } catch (e) { /* 首次保存无旧文件 */ }
        await rename(tmp, stateFile)
      } catch (e) { /* 写失败不阻塞 */ }
    })
    await saveChain
  }
  loadState()

  // 可选服务惰性解析：apply 阶段它们可能还没挂载（0.1.7 的 webServer 已踩过一次），
  // 首次成功解析后缓存。若在 apply 时读取并缓存 undefined，功能会永久失效。
  const resolvedServices = new Map()
  const service = (name) => {
    if (resolvedServices.has(name)) return resolvedServices.get(name)
    const value = ctx.get(name)
    if (value !== undefined) resolvedServices.set(name, value)
    return value
  }
  const workspaceRegistry = () => service('workspaceRegistry')
  const approval = () => service('approval')
  const systemPrompt = () => service('systemPrompt')

  // ---------- 会话授予（"本会话总是允许"） ----------
  // grants: sessionId -> Set<ruleKey>；pending: callId -> {resolve, tool, arg, rule, agent}
  const grants = new Map()
  const pendingAsks = new Map()
  const ASK_PREFIX = '[dsh-permissions-ask] '
  function grantKeyOf(rule) {
    return rule.source + '|' + rule.action + '|' + rule.raw
  }
  function hasGrant(agent, rule) {
    const sid = agent && agent.session ? String(agent.session.id) : ''
    const set = grants.get(sid)
    return set !== undefined && set.has(grantKeyOf(rule))
  }
  function addGrant(agent, rule) {
    const sid = agent && agent.session ? String(agent.session.id) : ''
    if (sid === '') return
    let set = grants.get(sid)
    if (set === undefined) { set = new Set(); grants.set(sid, set) }
    set.add(grantKeyOf(rule))
  }
  function grantsOfSession(sid) {
    const set = grants.get(sid)
    if (set === undefined) return []
    return [...set].map((key) => {
      const sep1 = key.indexOf('|')
      const sep2 = key.indexOf('|', sep1 + 1)
      return { source: key.slice(0, sep1), action: key.slice(sep1 + 1, sep2), raw: key.slice(sep2 + 1) }
    })
  }

  // 抢答器：拦截自家 ask 问询（reason 带 ASK_PREFIX），改走 /api/dperm/ask 的三选 UI。
  // 无条件注册：非自家 reason 一律 next() 放行；注册时 approval 尚未挂载也不会漏接。
  ctx.on('approval/request', (req, next) => {
    if (req.signal && req.signal.aborted) return next()
    if (typeof req.reason !== 'string' || !req.reason.startsWith(ASK_PREFIX)) return next()
    const callId = String(req.callId !== undefined ? req.callId : Math.random().toString(36).slice(2))
    return new Promise((resolve) => {
      const entry = {
        resolve,
        toolName: req.toolName,
        agent: req.agent,
        rule: req.reason.slice(ASK_PREFIX.length),
        dispose: undefined,
      }
      pendingAsks.set(callId, entry)
      // 回合被取消（用户点停止 / 调用被中止）时必须清理：否则该条目永久驻留，
      // /api/dperm/ask 会一直返回它 → 徽章长期闪"待确认"且用户答了也没用。
      if (req.signal !== undefined) {
        const onAbort = () => {
          if (pendingAsks.get(callId) === entry) pendingAsks.delete(callId)
          resolve('cancelled')
        }
        req.signal.addEventListener('abort', onAbort, { once: true })
        entry.dispose = () => req.signal.removeEventListener('abort', onAbort)
      }
      try { ctx.emit('dsh-permissions/ask-pending', callId) } catch (e) {}
    })
  }, { prepend: true })

  function settleAsk(callId, choice) {
    const p = pendingAsks.get(callId)
    if (p === undefined) return false
    pendingAsks.delete(callId)
    if (typeof p.dispose === 'function') p.dispose()
    if (choice === 'always') {
      // rule 字符串就是 grantKey 格式（source|action|raw 由引擎拼装传入 reason）
      const sid = p.agent && p.agent.session ? String(p.agent.session.id) : ''
      if (sid !== '') {
        let set = grants.get(sid)
        if (set === undefined) { set = new Set(); grants.set(sid, set) }
        set.add(p.rule)
      }
      p.resolve('allowed-once')
    } else if (choice === 'once') {
      p.resolve('allowed-once')
    } else {
      p.resolve('rejected')
    }
    return true
  }

  function getMerged(keys) {
    const key = keys.join('|')
    const hit = mergedCache.get(key)
    if (hit !== undefined && hit.rev === rulesRev) return hit.rules
    const ws = (current && current.workspaces) || {}
    const rules = mergeRules(keys.map((k) => ({
      source: k,
      set: k === 'global'
        ? { hard: current.hard || [], deny: current.deny || [], ask: current.ask || [], allow: current.allow || [] }
        : (ws[k.slice(3)] || EMPTY),
    })))
    mergedCache.set(key, { rev: rulesRev, rules })
    return rules
  }

  // ---------- 作用域解析（Workspace 实体字段是 id；SessionHeader.cwd 锚定） ----------
  async function resolveWorkspaceId(agent) {
    if (agent === undefined || agent === null) return undefined
    const sess = agent.session
    const cwd = sess && sess.header ? sess.header.cwd : undefined
    if (cwd === undefined || cwd === null || cwd === '') return undefined
    if (wsCache.has(cwd)) return wsCache.get(cwd)
    let id
    try {
      const registry = workspaceRegistry()
      const ws = registry !== undefined ? await registry.resolveByPath(cwd) : undefined
      id = ws && ws.id ? String(ws.id) : undefined
    } catch (e) { id = undefined }
    wsCache.set(cwd, id)
    return id
  }

  // ---------- 会话审批策略（仅 ask 跟随；hard/deny 永不受影响） ----------
  function effectivePolicy(agent) {
    const approvalService = approval()
    if (approvalService === undefined) return 'ask'
    let policy
    try {
      const sess = agent && agent.session
      policy = sess ? approvalService.overrideOf(sess) : undefined
    } catch (e) { policy = undefined }
    if (policy !== undefined && policy !== null) return policy
    const cfg = approvalService.config
    return cfg && cfg.policy ? cfg.policy : 'ask'
  }

  // ---------- 决策引擎（含审计环形缓冲 + 规则命中计数 + JSONL 持久化） ----------
  const audit = []
  let auditSeq = 0
  const ruleHits = new Map() // key: source|action|raw → count
  const historyFile = path.join(process.env.DSH_HOME || path.join(homedir(), '.dsh'), 'dsh-permissions-history.jsonl')
  function countHit(rule) {
    const key = rule.source + '|' + rule.action + '|' + rule.raw
    ruleHits.set(key, (ruleHits.get(key) || 0) + 1)
  }
  function clipText(text) {
    const s = String(text === undefined || text === null ? '' : text)
    return s.length > 80 ? s.slice(0, 80) : s
  }
  // 启动时重放历史尾部：恢复日志环 + 命中计数（异步，不阻塞启动）
  ;(async () => {
    try {
      const text = await readFile(historyFile, 'utf8')
      const lines = text.split('\n').filter((l) => l.trim() !== '')
      const tail = lines.slice(-200)
      for (const line of tail) {
        try {
          const e = JSON.parse(line)
          if (e.seq > auditSeq) auditSeq = e.seq
          audit.push(e)
          if (e.ruleRaw && e.decision && e.decision !== 'fallback' && e.decision !== 'engine-error') {
            // 重放命中计数：日志行带 ruleKey 时直接用；否则按 ruleRaw 反推（作用域不可知，归 global）
            const key = e.ruleKey || ('global|' + (e.decision === 'allow' ? 'allow' : e.decision === 'ask' ? 'ask' : e.decision) + '|' + e.ruleRaw)
            ruleHits.set(key, (ruleHits.get(key) || 0) + 1)
          }
        } catch (err) { /* 跳过坏行 */ }
      }
    } catch (e) { /* 文件不存在即首次启动 */ }
  })()
  let historyBytes = 0
  let trimScheduled = false
  // 以磁盘实际大小为起点：否则已超阈值的旧文件要等本进程再写满 2MB 才会被裁剪
  stat(historyFile).then((st) => { historyBytes = st.size }).catch(() => {})
  function pushAudit(entry) {
    // ts 供界面展示「什么时候被拦」；历史日志行没有该字段，前端按缺失处理。
    const full = Object.assign({ seq: ++auditSeq, ts: Date.now() }, entry)
    audit.push(full)
    if (audit.length > 200) audit.shift()
    // 持久化：追加一行 JSON（含 ruleKey 供重放）；文件超 2MB 时截断为尾部 200 行
    const key = entry.ruleRaw !== undefined && entry.decision !== 'fallback' && entry.decision !== 'engine-error'
      ? ((entry.source !== 'none' && entry.source !== 'policy-never' && entry.source !== 'grant' ? entry.source : 'global') + '|' + (entry.decision === 'allow' ? 'allow' : entry.decision === 'ask' ? 'ask' : entry.decision) + '|' + entry.ruleRaw)
      : undefined
    const line = JSON.stringify(Object.assign({}, full, key !== undefined ? { ruleKey: key } : {})) + '\n'
    historyBytes += line.length
    appendFile(historyFile, line, 'utf8').catch(() => {})
    if (historyBytes > 2 * 1024 * 1024 && !trimScheduled) {
      trimScheduled = true
      ;(async () => {
        try {
          await mkdir(path.dirname(historyFile), { recursive: true })
          const keep = audit.map((e) => JSON.stringify(e) + '\n').join('')
          await writeFile(historyFile, keep, 'utf8')
          historyBytes = keep.length
        } catch (e) { /* 截断失败下次再试 */ }
        trimScheduled = false
      })()
    }
  }
  // 取会话工作目录；拿不到就不干预匹配。
  function sessionCwd(agent) {
    try { return agent && agent.session && agent.session.header ? agent.session.header.cwd : undefined } catch (e) { return undefined }
  }

  // 一个路径用于匹配的形式：工作区内 → 相对路径；越界 → 绝对路径。
  // 这样 `grep(/)` 这类「绝对路径」规则只命真正越界的访问，既不误伤工作区文件，
  // 也不会被 `../../etc` 这种相对逃逸绕过。只影响匹配，不改下发给工具的参数。
  function matchPath(value, cwd) {
    const abs = path.resolve(cwd, value)
    const rel = path.relative(cwd, abs)
    const inside = rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep))
    return inside ? (rel === '' ? '.' : rel) : abs
  }

  // 文件类工具（read/write/edit/glob/grep/read_image）的 path 归一化。
  function matchableArgs(agent, tool, args) {
    if (!FILE_TOOLS.includes(tool) || args === null || typeof args !== 'object') return args
    const cwd = sessionCwd(agent)
    if (typeof cwd !== 'string' || cwd === '') return args
    let next
    for (const key of ['file_path', 'path']) {
      const value = args[key]
      if (typeof value !== 'string' || value === '') continue
      const nextValue = matchPath(value, cwd)
      if (nextValue === value) continue
      ;(next = next || Object.assign({}, args))[key] = nextValue
    }
    return next || args
  }

  // 透明前缀：剥掉它们才看得到真正执行的命令（sudo find /、timeout 5 find / ...）。
  const TRANSPARENT_PREFIXES = /^(?:(?:sudo|env|command|exec|nohup|nice|stdbuf|time)\s+)+/i
  const TIMEOUT_PREFIX = /^timeout\s+(?:-\S+\s+)*\d+(?:\.\d+)?[smhd]?\s+/i

  // 展开常见 shell 变量与家目录写法，让 `find $HOME` 和 `find /Users/...` 等价。
  function expandShellVars(text, cwd) {
    const home = process.env.HOME || homedir()
    return text
      .replace(/\$\{HOME\}/g, home)
      .replace(/\$HOME(?![A-Za-z0-9_])/g, home)
      .replace(/\$\{PWD\}/g, cwd)
      .replace(/\$PWD(?![A-Za-z0-9_])/g, cwd)
      .replace(/(^|[\s;|&(])~(?=\/|[\s;|&)]|$)/g, (match, lead) => lead + home)
  }

  function stripTransparentPrefix(segment) {
    let out = segment
    for (let i = 0; i < 4; i += 1) {
      const before = out
      out = out.replace(TRANSPARENT_PREFIXES, '').replace(TIMEOUT_PREFIX, '')
      if (out === before) break
    }
    return out
  }

  // 去掉引号，但把引号内的 shell 分隔符换成占位符：
  // `ssh mn "rm -f a; rm -rf b"` 里的 rm 是**远程**命令，被当成本地命令按段拆开匹配
  // 就会误拦（实际本地只跑了 ssh）。占位符不会被 matchRule 的段切分切开。
  const QUOTED_SEPARATOR = '\u0001'
  function stripQuotes(text) {
    let out = ''
    let quote = null
    for (const ch of text) {
      if (quote !== null) {
        if (ch === quote) { quote = null; continue }
        out += ch === ';' || ch === '|' || ch === '&' ? QUOTED_SEPARATOR : ch
        continue
      }
      if (ch === '"' || ch === "'") { quote = ch; continue }
      out += ch
    }
    return out
  }

  function normalizePathTokens(text, cwd) {
    return text.replace(/(^|[\s;|&()])((?:\.{1,2}\/|\/)[^\s;|&()'"]*)/g, (whole, lead, token) => {
      const nextToken = matchPath(token, cwd)
      return nextToken === token ? whole : lead + nextToken
    })
  }

  // 命令类工具：产出「用于匹配的候选命令串」。所有变换只服务匹配，真正执行的命令不改。
  // 变换顺序：逐段展开变量/去引号/剥透明前缀 → 路径归一化 → 再补一层 bash -c 的内层命令。
  function matchableCommands(agent, tool, args) {
    if (tool !== 'bash' && tool !== 'pwsh') return undefined
    if (args === null || typeof args !== 'object') return undefined
    const cwd = sessionCwd(agent)
    const command = args.command
    if (typeof cwd !== 'string' || cwd === '' || typeof command !== 'string' || command === '') return undefined
    // 顺序很关键：先把整串去引号（引号内的分隔符变占位符），再按分隔符切段。
    // 反过来会把 `ssh mn "rm -f a; rm -rf b"` 里的远程命令切成独立段、误判成本地命令。
    const transform = (text) => normalizePathTokens(
      stripQuotes(expandShellVars(text, cwd))
        .split(/(&&|\|\||;|\|)/)
        .map((part) => {
          if (part === '&&' || part === '||' || part === ';' || part === '|') return part
          return stripTransparentPrefix(part)
        })
        .join(''),
      cwd,
    )
    const out = [transform(command)]
    // bash -c "..." / sh -c '...' / eval "..."：内层命令同样是「真正执行的命令」
    const nested = /(?:^|[\s;&|])(?:bash|sh|zsh|dash)(?:\s+-[A-Za-z]+)*?\s+-c\s+(.+)$/i.exec(out[0])
    const evaluated = /(?:^|[\s;&|])eval\s+(.+)$/i.exec(out[0])
    const inner = nested !== null ? nested[1] : (evaluated !== null ? evaluated[1] : undefined)
    if (inner !== undefined) {
      const next = transform(inner)
      if (next !== '' && !out.includes(next)) out.push(next)
    }
    return out
  }

  ctx.on('tools/pre-execute', async (exec, next) => {
    let tool = '?'
    try {
      tool = exec.name
      if (!current || !current.enabled) return next()
      if (exec.agent === undefined || exec.agent === null) return next()
      const arg = clipText(primaryArgOf(tool, exec.arguments))
      let wsId
      try { wsId = await resolveWorkspaceId(exec.agent) } catch (e) { wsId = undefined }
      const keys = wsId !== undefined ? ['global', 'ws:' + wsId] : ['global']
      const merged = getMerged(keys)
      // 命令类工具用「归一化后的候选串」匹配：否则 `find /work/src`（工作区内的绝对路径）
      // 会先命中 bash(find /) 而没机会证明自己没越界。任意候选命中即算命中。
      const candidates = matchableCommands(exec.agent, tool, exec.arguments)
      let rule
      if (candidates !== undefined) {
        for (const candidate of candidates) {
          rule = evaluate(merged, tool, Object.assign({}, exec.arguments, { command: candidate }))
          if (rule !== undefined) break
        }
      } else {
        rule = evaluate(merged, tool, matchableArgs(exec.agent, tool, exec.arguments))
      }
      if (rule === undefined) {
        pushAudit({ tool, arg, decision: 'fallback', source: 'none' })
        return next()
      }
      countHit(rule)
      if (rule.action === 'hard') {
        pushAudit({ tool, arg, decision: 'hard', source: rule.source, ruleRaw: rule.raw })
        return { kind: 'deny', reason: '[dsh-permissions] hard-deny (above full access, not exemptable) [' + sourceLabel(rule.source) + ' · hard]: ' + rule.raw }
      }
      if (rule.action === 'deny') {
        pushAudit({ tool, arg, decision: 'deny', source: rule.source, ruleRaw: rule.raw })
        return { kind: 'deny', reason: '[dsh-permissions] denied by rule [' + sourceLabel(rule.source) + ' · deny]: ' + rule.raw }
      }
      if (rule.action === 'allow') {
        pushAudit({ tool, arg, decision: 'allow', source: rule.source, ruleRaw: rule.raw })
        return next()
      }
      if (effectivePolicy(exec.agent) === 'never') {
        pushAudit({ tool, arg, decision: 'allow', source: 'policy-never', ruleRaw: rule.raw })
        return next()
      }
      // 会话授予：本会话已"总是允许"过这条规则 → 直接放行
      if (hasGrant(exec.agent, rule)) {
        pushAudit({ tool, arg, decision: 'allow', source: 'grant', ruleRaw: rule.raw })
        return next()
      }
      // 走自定义三选审批（仅本次 / 本会话总是允许 / 拒绝）；approval 缺失则回退注册表 ask（fail closed）
      const approvalService = approval()
      if (approvalService !== undefined) {
        pushAudit({ tool, arg, decision: 'ask', source: rule.source, ruleRaw: rule.raw })
        const outcome = await approvalService.request({
          agent: exec.agent,
          toolName: tool,
          callId: exec.callId,
          reason: ASK_PREFIX + grantKeyOf(rule),
          // 弹窗文案走本地化通道（reason 仍带 ASK_PREFIX 供自家抢答器识别）
          displayReason: askTexts(rule),
          signal: exec.signal,
        })
        if (outcome === 'allowed-once') {
          pushAudit({ tool, arg, decision: 'allow', source: rule.source, ruleRaw: rule.raw })
          return next()
        }
        return { kind: 'deny', reason: '[dsh-permissions] user rejected ' + tool + ' (rule [' + sourceLabel(rule.source) + ' · ask]: ' + rule.raw + ')' }
      }
      pushAudit({ tool, arg, decision: 'ask', source: rule.source, ruleRaw: rule.raw })
      return {
        kind: 'ask',
        reason: '[dsh-permissions] rule requires confirmation [' + sourceLabel(rule.source) + ' · ask]: ' + rule.raw,
        displayReason: askTexts(rule),
      }
    } catch (err) {
      pushAudit({ tool, arg: '', decision: 'engine-error', source: 'none' })
      return next()
    }
  })

  const promptService = systemPrompt()
  if (promptService !== undefined) {
    ctx.effect(() => promptService.section({
      name: 'active-permission-rules',
      order: 108,
      text: () => summaryText(current),
    }))
  }

  // ---------- 设置页专用 HTTP 路由 ----------
  // api-proxy 的 settings.describe 只暴露硬编码白名单命名空间，自定义命名空间
  // 无法经官方 settings API 触达。引擎用自己持有的 SettingsScope 直读直写，
  // 通过自建路由 /api/dperm/* 服务自己的设置页（同源 fetch，无 CORS）。
  // 子路由：GET/POST /rules（读写规则）、GET /log（决策日志）、GET /match-test（试算器）。
  const webServer = ctx.get('webServer')
  if (webServer !== undefined) {
    ctx.effect(() => webServer.register({
      kind: 'prefix',
      path: '/api/dperm',
      handler: async (req, res) => {
        const send = (code, body) => {
          res.writeHead(code, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-cache',
          })
          res.end(JSON.stringify(body))
        }
        // 浏览器认证（dsh ≥ 0.1.2-alpha.2）：connection.isAuthenticated 只做
        // cookie 校验（authorizeIndex 会写 303/401 响应且仅适用于 / 路径，
        // 对 API 路由会误拦）。旧版无此方法则放行。
        try {
          const connection = ctx.get('connection')
          if (connection !== undefined && typeof connection.isAuthenticated === 'function') {
            if (!connection.isAuthenticated(req)) {
              send(401, { ok: false, error: 'unauthorized' })
              return
            }
          }
        } catch (e) { /* 认证检查异常不阻塞（保守：记录但继续） */ }
        try {
          const pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname)
          if (pathname === '/api/dperm/ask' && req.method === 'GET') {
            const list = []
            for (const entry of pendingAsks) {
              list.push({ callId: entry[0], toolName: entry[1].toolName })
            }
            send(200, { ok: true, pending: list })
            return
          }
          if (pathname === '/api/dperm/ask/answer' && req.method === 'POST') {
            let raw = ''
            for await (const chunk of req) raw += chunk
            let body
            try {
              body = JSON.parse(raw)
            } catch (e) {
              send(400, { ok: false, error: 'invalid JSON body' })
              return
            }
            const ok = settleAsk(String(body.callId || ''), String(body.choice || ''))
            send(200, { ok })
            return
          }
          if (pathname === '/api/dperm/grants' && req.method === 'GET') {
            const q = new URL(req.url ?? '/', 'http://x').searchParams
            const sid = q.get('session')
            if (sid) {
              send(200, { ok: true, grants: grantsOfSession(sid) })
              return
            }
            // 无参数：列出全部会话的授予（含 sessionId）
            const all = []
            for (const entry of grants) {
              for (const g of grantsOfSession(entry[0])) {
                all.push(Object.assign({ sessionId: entry[0] }, g))
              }
            }
            send(200, { ok: true, grants: all })
            return
          }
          if (pathname === '/api/dperm/grants/revoke' && req.method === 'POST') {
            let raw = ''
            for await (const chunk of req) raw += chunk
            let body
            try {
              body = JSON.parse(raw)
            } catch (e) {
              send(400, { ok: false, error: 'invalid JSON body' })
              return
            }
            const sid = String(body.session || '')
            const key = String(body.key || '')
            const set = grants.get(sid)
            if (set !== undefined) {
              if (key === '') set.clear()
              else set.delete(key)
            }
            send(200, { ok: true })
            return
          }
          if (pathname === '/api/dperm/workspaces' && req.method === 'GET') {
            let workspaces = []
            const registry = workspaceRegistry()
            if (registry !== undefined && typeof registry.list === 'function') {
              try {
                workspaces = registry.list().map((w) => ({ id: String(w.id ?? w.workspaceId ?? ''), title: String(w.title ?? '') }))
              } catch (e) { workspaces = [] }
            }
            send(200, { ok: true, workspaces })
            return
          }
          if (pathname === '/api/dperm/stats' && req.method === 'GET') {
            const hits = []
            for (const entry of ruleHits) {
              const [key, count] = entry
              const sep1 = key.indexOf('|')
              const sep2 = key.indexOf('|', sep1 + 1)
              hits.push({ source: key.slice(0, sep1), action: key.slice(sep1 + 1, sep2), raw: key.slice(sep2 + 1), count })
            }
            send(200, { ok: true, totalDecisions: auditSeq, hits })
            return
          }
          if (pathname === '/api/dperm/log' && req.method === 'GET') {
            const q = new URL(req.url ?? '/', 'http://x').searchParams
            const limit = Math.min(Number(q.get('limit')) || 60, 200)
            send(200, { ok: true, entries: audit.slice(-limit).reverse() })
            return
          }
          if (pathname === '/api/dperm/match-test' && req.method === 'GET') {
            const q = new URL(req.url ?? '/', 'http://x').searchParams
            const tool = String(q.get('tool') || '')
            const arg = String(q.get('arg') || '')
            const wsId = q.get('workspaceId')
            const keys = wsId ? ['global', 'ws:' + wsId] : ['global']
            const merged = getMerged(keys)
            const rule = evaluate(merged, tool, arg)
            send(200, {
              ok: true,
              outcome: rule ? rule.action : 'none',
              rule: rule ? { action: rule.action, raw: rule.raw, source: rule.source } : null,
              scopes: keys,
              mergedCount: merged.length,
            })
            return
          }
          if (pathname === '/api/dperm/rules') {
            if (req.method === 'GET') {
              await loadState()
              send(200, { ok: true, value: current })
              return
            }
            if (req.method === 'POST') {
              let raw = ''
              for await (const chunk of req) raw += chunk
              let section
              try {
                section = JSON.parse(raw)
              } catch (e) {
                send(400, { ok: false, error: 'invalid JSON body' })
                return
              }
              const invalid = validateSection(section)
              if (invalid !== undefined) {
                send(400, { ok: false, error: invalid })
                return
              }
              // 合并到默认值之上：只提交部分字段时，未提交的规则保留默认而不是被清空
              await saveState(Object.assign(defaultState(), section))
              send(200, { ok: true, value: current })
              return
            }
          }
          send(404, { ok: false, error: 'not found' })
        } catch (e) {
          send(500, { ok: false, error: e instanceof Error ? e.message : String(e) })
        }
      },
    }), 'dsh-permissions: rules route')
  }
}
