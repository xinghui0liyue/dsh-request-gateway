// 规则型钩子：无状态、声明式的请求改写。在处理器型钩子（如 context-replace）之后执行。
//
// 支持的类型（每条形如 { id?, enabled?, type, ... }，enabled=false 跳过）：
//   drop-tools   { names: ["workflow", ...] }          从请求体 tools 数组里删掉同名工具项
//   drop-lines   { prefixes: ["..."], scope? }        按行删除文本里以这些前缀开头的行（scope: messages|system|both，默认 both）

function lineMatches(line, prefixes) {
  const t = String(line).trimStart()
  return prefixes.some((p) => p && t.startsWith(p))
}

function dropLinesInText(text, prefixes) {
  const lines = String(text).split('\n')
  const kept = lines.filter((l) => !lineMatches(l, prefixes))
  return { text: kept.join('\n'), removed: lines.length - kept.length }
}

function dropLinesInMessages(messages, prefixes) {
  let removed = 0
  for (const m of messages) {
    if (!m) continue
    const c = m.content
    if (typeof c === 'string') {
      const r = dropLinesInText(c, prefixes)
      if (r.removed) { m.content = r.text; removed += r.removed }
    } else if (Array.isArray(c)) {
      for (const b of c) {
        if (b && b.type === 'text' && typeof b.text === 'string') {
          const r = dropLinesInText(b.text, prefixes)
          if (r.removed) { b.text = r.text; removed += r.removed }
        }
      }
    }
  }
  return removed
}

function dropLinesInSystem(system, prefixes) {
  let removed = 0
  if (typeof system === 'string') {
    const r = dropLinesInText(system, prefixes)
    removed += r.removed
    return { removed, system: r.text }
  }
  if (Array.isArray(system)) {
    for (const b of system) {
      if (b && b.type === 'text' && typeof b.text === 'string') {
        const r = dropLinesInText(b.text, prefixes)
        if (r.removed) { b.text = r.text; removed += r.removed }
      }
    }
  }
  return { removed }
}

function applyRule(body, rule) {
  if (!rule || rule.enabled === false) return { changed: false, summary: '' }
  const type = String(rule.type || '')
  const rid = rule.id || type
  if (type === 'drop-tools') {
    const names = new Set(Array.isArray(rule.names) ? rule.names : [])
    if (!names.size || !Array.isArray(body.tools)) return { changed: false, summary: '' }
    const before = body.tools.length
    body.tools = body.tools.filter((t) => !(t && names.has(t.name)))
    const removed = before - body.tools.length
    return { changed: removed > 0, summary: removed ? rid + ': drop-tools ' + removed + ' 项' : '' }
  }
  if (type === 'drop-lines') {
    const prefixes = Array.isArray(rule.prefixes) ? rule.prefixes : []
    if (!prefixes.length) return { changed: false, summary: '' }
    const scope = String(rule.scope || 'both')
    let removed = 0
    if ((scope === 'both' || scope === 'system') && body.system !== undefined) {
      const r = dropLinesInSystem(body.system, prefixes)
      removed += r.removed
      if (typeof body.system === 'string' && r.removed && typeof r.system === 'string') body.system = r.system
    }
    if ((scope === 'both' || scope === 'messages') && Array.isArray(body.messages)) {
      removed += dropLinesInMessages(body.messages, prefixes)
    }
    return { changed: removed > 0, summary: removed ? rid + ': drop-lines ' + removed + ' 行' : '' }
  }
  return { changed: false, summary: rid + ': 未知规则类型 ' + type }
}

// 原地改 body（tools/system/messages），返回 { changed, summary: [] }
export function applyRules(body, rules) {
  const out = { changed: false, summary: [] }
  if (!body || typeof body !== 'object' || !Array.isArray(rules)) return out
  for (const rule of rules) {
    try {
      const r = applyRule(body, rule)
      if (r.changed) out.changed = true
      if (r.summary) out.summary.push(r.summary)
    } catch (e) {
      out.summary.push((rule && (rule.id || rule.type || 'rule')) + ': 出错 ' + String((e && e.message) || e))
    }
  }
  return out
}
