// 内置处理器：context-replace（从 dsh-context-replace 的代理请求处理逻辑搬来）。
// 做的事：给 user 消息注入 ctxmark 标签；把 marker 之前整段换成 base（+ 全局设置文件）；
// 按需追加增量提醒 / 插件提示；按 usage 记录增长量。状态文件在 stateDir 下（tags/、tokens.json、nudge-*.json、notices.json、sessions.json）。
import path from 'node:path'
import { resolveFiles, readBase, readMeta } from './files.mjs'
import { replaceMessages, loadGlobalSettingsText, findMarkerHit } from './replace.mjs'
import { loadTagState, saveTagState, tagMessages, latestTagOf, realignTagState, contentSig } from './tags.mjs'
import { recordUsage, growthOf, syncTokenMonitorSwitch } from './monitor.mjs'
import { decideNudge, markNudged, takeNotice } from './notify.mjs'

export const DEFAULTS = {
  enabled: true,
  passThroughOnError: false,
  autoBackup: true,
  autoBackupKeep: 3,
  baseDir: '',
  filenameWithSessionName: true,
  extendMatch: false,
  tokenMonitor: true,
  nudge: true,
  rulesFile: '',
  rulesApplyMode: 'inject',
  processRule: 'neutral',
  globalSettingsFiles: ['$DSH_HOME/AGENTS.md'],
  nudgeGrowthThreshold: 50000,
  nudgeCooldownMin: 30,
  nudgeText: '',
  nudgeTextNoBase: '',
  sessionsRoot: '',
}

function tagHint(oldMarker, newMarker, mode) {
  if (!newMarker) return ''
  const lines = ['\n\n[marker 信息]']
  if (mode === 'first') lines.push('旧 marker：无（这个会话还没有 base）')
  else lines.push('旧 marker（meta 里当前的）：' + (oldMarker || '（缺失）'))
  lines.push('新 marker（这次处理完要填的）：' + newMarker + '（每轮由 dsh-context-replace 注入，下一轮仍在）')
  lines.push(mode === 'first'
    ? '初次处理：把 base 写到它那条消息之前，marker 填这串新 marker。先调 ctx_process 工具，它会一次返回新旧 marker 和规则。'
    : '增量处理：把旧 marker 之后到新 marker 那条消息之前的内容折进 base，marker 换成这串新 marker。先调 ctx_process 工具，它会一次返回新旧 marker 和规则。')
  return lines.join('\n')
}

// DSH 内部生成/更新会话标题的请求：只有一条 user 消息，文本以固定前缀开头（带同一个 session id）。
export function isSessionTitleRequest(body) {
  const msgs = body && Array.isArray(body.messages) ? body.messages : null
  if (!msgs || msgs.length !== 1) return false
  const m = msgs[0]
  if (!m || m.role !== 'user') return false
  const txt = typeof m.content === 'string'
    ? m.content
    : (Array.isArray(m.content) ? m.content.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('\n') : '')
  return txt.startsWith('Generate the session title from this JSON array') || txt.startsWith('Update the session title from this JSON object')
}

// tags 的下标键是否还和当前 messages 对得上：逐条比内容签名（有 sig 的条目才算）。
export function tagsAligned(messages, tagState) {
  const entries = (tagState && tagState.entries) || {}
  let withSig = 0
  let matched = 0
  for (const k of Object.keys(entries)) {
    const e = entries[k]
    if (!e || !e.tag || !e.sig) continue
    withSig++
    const i = Number(k)
    const m = messages[i]
    if (m && m.role === 'user' && contentSig(m) === e.sig) matched++
  }
  return { withSig, matched, aligned: withSig > 0 ? matched === withSig : true }
}

// 找 marker 命中的消息下标：下标对得上就按已有标签找；对不上按内容签名重新对齐再找；最后回退原始消息。
export function resolveMarker(messages, marker, tagState) {
  const st = tagsAligned(messages, tagState)
  if (st.aligned) {
    const pre = tagMessages(messages, tagState, { alloc: false })
    let hit = findMarkerHit(pre.tagged, marker, 0)
    if (hit < 0) hit = findMarkerHit(messages, marker, 0)
    if (hit >= 0) return { hit, state: tagState, realigned: false, matched: 0 }
  }
  const re = realignTagState(messages, tagState)
  if (re.changed) {
    const pre2 = tagMessages(messages, re.state, { alloc: false })
    let hit2 = findMarkerHit(pre2.tagged, marker, 0)
    if (hit2 < 0) hit2 = findMarkerHit(messages, marker, 0)
    if (hit2 >= 0) return { hit: hit2, state: re.state, realigned: true, matched: re.matched }
  }
  const hit0 = findMarkerHit(messages, marker, 0)
  return { hit: hit0, state: tagState, realigned: false, matched: 0 }
}

export function create({ id, config, stateDir, gatewayConfig, log = () => {} }) {
  const conf = { ...DEFAULTS, ...(config || {}) }
  // 处理器可单独指定 stateDir（关联 dsh-context-replace 时把它指到 replace 的 state，ctx_* 工具写的东西才同一份）
  conf.stateDir = conf.stateDir ? path.resolve(conf.stateDir) : stateDir
  if (!conf.sessionsRoot && process.env.DSH_HOME) conf.sessionsRoot = path.join(process.env.DSH_HOME, 'sessions')
  // notify.mjs 里读的是 config.replace.enabled / passThroughOnError，这里把处理器配置映射成同样形状
  conf.replace = { enabled: conf.enabled !== false, passThroughOnError: conf.passThroughOnError === true }
  if (gatewayConfig && gatewayConfig.configError) conf.configError = gatewayConfig.configError
  const logCtx = (...a) => log('[ctx]', ...a)

  function replyReplaceError(sid, reason) {
    logCtx('fail', 'sid=' + sid, reason, 'passThrough=' + (conf.replace.passThroughOnError === true))
    if (conf.replace.passThroughOnError === true) return { changed: false }
    const message = '本会话上下文替换功能异常：' + reason + '。请交由其它会话排查处理，或禁用本会话的上下文替换（调用 ctx_toggle 工具，sid=' + sid + '，action=disable；或手工把该会话的 base/meta 文件名加 _disable 后缀）。'
    return { respond: { status: 400, body: { type: 'error', error: { type: 'context_replace_error', message } } } }
  }

  async function onRequest({ sid, isCompact, body }) {
    if (isCompact) return { changed: false }
    if (!conf.replace.enabled) return { changed: false }
    if (!sid) return { changed: false }
    try {
      syncTokenMonitorSwitch(conf.stateDir, !!conf.tokenMonitor)
      if (isSessionTitleRequest(body)) {
        logCtx('skip', 'sid=' + sid, 'title-request')
        return { skipUsage: true }
      }
      if (!Array.isArray(body.messages)) return { changed: false }
      const files = resolveFiles({ config: conf, stateDir: conf.stateDir, sid })
      if (files.exists && files.basePath) {
        const base = readBase(files.basePath)
        const metaFile = readMeta(files.metaPath)
        if (!(base && metaFile && metaFile.marker)) {
          logCtx('skip', 'sid=' + sid, 'base-or-meta-invalid')
          return replyReplaceError(sid, 'base 或 meta 缺失/损坏，无法替换（base 文件或 meta.marker 读不到）')
        }
        const meta = { baseKey: String(metaFile.updatedAt || '') }
        const gs = loadGlobalSettingsText(conf)
        if (gs.errors.length) logCtx('global-settings', gs.errors.join('; '))
        const marker = metaFile.marker
        let tagState = loadTagState(conf.stateDir, sid)
        const found = resolveMarker(body.messages, marker, tagState)
        let hit = found.hit
        if (found.realigned) {
          tagState = found.state
          logCtx('realign', 'sid=' + sid, 'matched=' + found.matched, 'hit=' + hit)
        }
        if (hit >= 0) {
          const now = new Date()
          const { tagged, order } = tagMessages(body.messages, tagState, { alloc: true, start: hit, now })
          for (const k of Object.keys(tagState.entries)) {
            const i = Number(k)
            if (!(i >= hit && i < body.messages.length)) delete tagState.entries[k]
          }
          tagState.order = order
          saveTagState(conf.stateDir, sid, tagState)
          const latestTag = latestTagOf(tagState, order)
          const r = replaceMessages({ messages: tagged, marker, base, globalSettings: gs.text, hitIndex: hit })
          if (r.changed) {
            body.messages = r.messages
            const growth = growthOf(conf.stateDir, sid)
            const d = decideNudge({ config: conf, stateDir: conf.stateDir, sid, files, growth, messages: body.messages })
            if (d.nudge) {
              body.messages = [...body.messages, { role: 'user', content: [{ type: 'text', text: d.text + tagHint(marker, latestTag, d.mode) }] }]
              markNudged(conf.stateDir, sid, d.fp)
            }
            const nt = takeNotice(conf.stateDir, sid)
            if (nt) {
              body.messages = [...body.messages, { role: 'user', content: [{ type: 'text', text: '[dsh-context-replace] ' + nt + '\n（这是插件提示：请在本轮回复里向用户说明这件事。）' }] }]
              logCtx('notice', 'sid=' + sid)
            }
            logCtx('applied', 'sid=' + sid, 'n=' + (body.messages.length - r.hitIndex), 'growth=' + growth, 'tags=' + order.length, d.nudge ? 'nudge=' + d.mode : 'nudge=no(' + d.reason + ')')
            return { changed: true, meta }
          }
          logCtx('skip', 'sid=' + sid, r.reason)
          return { changed: false, meta }
        }
        logCtx('skip', 'sid=' + sid, 'anchor-not-found')
        return replyReplaceError(sid, 'marker 找不到（上下文里没有 meta.marker 对应的标签，可能 base 被改过或 marker 与当前上下文对不上）')
      } else if (files.isFirst) {
        const tagState = loadTagState(conf.stateDir, sid)
        const { tagged, order } = tagMessages(body.messages, tagState, { alloc: true, start: 0, now: new Date() })
        for (const k of Object.keys(tagState.entries)) {
          if (Number(k) >= body.messages.length) delete tagState.entries[k]
        }
        tagState.order = order
        saveTagState(conf.stateDir, sid, tagState)
        const latestTag = latestTagOf(tagState, order)
        body.messages = tagged
        const d = decideNudge({ config: conf, stateDir: conf.stateDir, sid, files, growth: growthOf(conf.stateDir, sid), messages: body.messages })
        if (d.nudge) {
          body.messages = [...body.messages, { role: 'user', content: [{ type: 'text', text: d.text + tagHint('', latestTag, d.mode) }] }]
          markNudged(conf.stateDir, sid, d.fp)
          logCtx('first-nudge', 'sid=' + sid)
        }
        const ntFirst = takeNotice(conf.stateDir, sid)
        if (ntFirst) {
          body.messages = [...body.messages, { role: 'user', content: [{ type: 'text', text: '[dsh-context-replace] ' + ntFirst + '\n（这是插件提示：请在本轮回复里向用户说明这件事。）' }] }]
          logCtx('notice', 'sid=' + sid)
        }
        return { changed: true }
      }
      return { changed: false }
    } catch (e) {
      logCtx('error', String((e && e.message) || e))
      return replyReplaceError(sid, '替换处理出错（' + String((e && e.message) || e) + '）')
    }
  }

  function onResponse({ sid, usage, status, meta }) {
    if (!usage || !(usage.input > 0) || !sid) return
    try {
      const r = recordUsage(conf.stateDir, sid, usage.input, { baseKey: (meta && meta.baseKey) || '' })
      if (r) log('[usage]', 'sid=' + sid, 'input=' + usage.input, 'growth=' + r.growth, 'baseline=' + r.baselineTokens, 'reset=' + r.reset)
    } catch (e) {
      log('[usage] parse-error', String((e && e.message) || e))
    }
  }

  return { id: id || 'context-replace', onRequest, onResponse, config: conf }
}
