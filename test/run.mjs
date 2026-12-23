// dsh-request-gateway 自测：node test/run.mjs
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { loadConfig, mergeConfig, DEFAULTS } from '../src/config/index.mjs'
import { applyRules } from '../src/hooks/rules.mjs'
import { create as createCR } from '../src/processors/context-replace/index.mjs'
import { createProxyHandler, parseUsageFromStream } from '../src/proxy/proxy.mjs'

const tests = []
function test(name, fn) { tests.push([name, fn]) }
function tmpDir(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ---------- config ----------
test('config: defaults + merge + json comments', () => {
  const c = mergeConfig(DEFAULTS, { gateway: { port: 19000 }, hooks: { rules: [{ id: 'x', type: 'drop-tools', names: ['a'] }] } })
  assert.equal(c.gateway.port, 19000)
  assert.equal(c.gateway.upstream, DEFAULTS.gateway.upstream)
  assert.equal(c.hooks.processors.length, 1)
  assert.equal(c.hooks.rules[0].type, 'drop-tools')
  const dir = tmpDir('rg-cfg-')
  const p = path.join(dir, 'config.json')
  fs.writeFileSync(p, '{\n  // 注释\n  "gateway": { "port": 18888 } /* 块注释 */\n}\n', 'utf8')
  const cfg = loadConfig(p)
  assert.equal(cfg.gateway.port, 18888)
  assert.equal(cfg.configError, undefined)
  assert.equal(cfg.stateDir, path.join(dir, 'state'))
})

// ---------- rules ----------
test('rules: drop-tools removes matching tool entries', () => {
  const body = { tools: [{ name: 'workflow' }, { name: 'pwsh' }, { name: 'plugin_manager' }] }
  const r = applyRules(body, [{ id: 'r1', type: 'drop-tools', names: ['workflow', 'plugin_manager'] }])
  assert.equal(r.changed, true)
  assert.deepEqual(body.tools.map((t) => t.name), ['pwsh'])
})

test('rules: drop-lines removes matching lines in messages and system', () => {
  const body = {
    system: 'keep1\nBrowser time zone for this request: Asia/Shanghai. Interpret.\nkeep2',
    messages: [
      { role: 'user', content: 'hello\nElapsed since the preceding model-visible message: 1m 58s.\nworld' },
      { role: 'user', content: [{ type: 'text', text: 'Browser time zone for this request: X\nreal text' }] },
    ],
  }
  const r = applyRules(body, [{ id: 'r2', type: 'drop-lines', prefixes: ['Browser time zone for this request:', 'Elapsed since the preceding model-visible message:'] }])
  assert.equal(r.changed, true)
  assert.equal(body.system, 'keep1\nkeep2')
  assert.equal(body.messages[0].content, 'hello\nworld')
  assert.equal(body.messages[1].content[0].text, 'real text')
})

test('rules: enabled=false rule is skipped; unknown type does not throw', () => {
  const body = { tools: [{ name: 'a' }] }
  const r1 = applyRules(body, [{ type: 'drop-tools', names: ['a'], enabled: false }])
  assert.equal(r1.changed, false)
  assert.equal(body.tools.length, 1)
  const r2 = applyRules(body, [{ id: 'x', type: 'no-such-type' }])
  assert.equal(r2.changed, false)
  assert.ok(r2.summary.length === 1)
})

// ---------- processor: context-replace ----------
const MARKER = '<ctxmark p="dsh-context-replace" t="00:00:00">0001</ctxmark>'
const SID = 's-test-1'
const TITLE = 'T1'
const BASE_TEXT = 'BASE TEXT 内容 ' + 'x'.repeat(60)

function prepare() {
  const root = tmpDir('rg-proc-')
  const stateDir = path.join(root, 'state'); fs.mkdirSync(stateDir, { recursive: true })
  const baseDir = path.join(root, 'base'); fs.mkdirSync(baseDir, { recursive: true })
  const agents = path.join(root, 'AGENTS.md'); fs.writeFileSync(agents, 'GLOBAL RULES TEXT', 'utf8')
  const baseName = TITLE + '_' + SID + '.md'
  fs.writeFileSync(path.join(baseDir, baseName), BASE_TEXT, 'utf8')
  fs.writeFileSync(path.join(baseDir, baseName.replace(/\.md$/, '.meta.json')), JSON.stringify({ marker: MARKER, updatedAt: '2026-12-23T00:00:00.000Z' }), 'utf8')
  fs.writeFileSync(path.join(stateDir, 'sessions.json'), JSON.stringify({ [SID]: { title: TITLE, cwd: root } }), 'utf8')
  const procConf = { baseDir, globalSettingsFiles: [agents], tokenMonitor: false, nudge: false, stateDir, sessionsRoot: path.join(root, 'nosessions') }
  return { root, stateDir, baseDir, agents, procConf }
}

test('processor context-replace: replaces messages before marker, keeps tail, tags it', async () => {
  const p1 = prepare()
  const proc = createCR({ id: 'context-replace', config: p1.procConf, stateDir: path.join(p1.root, 'gwstate'), gatewayConfig: {} })
  const body = { messages: [{ role: 'user', content: 'hello ' + MARKER + ' world' }] }
  const r = await proc.onRequest({ sid: SID, isCompact: false, body })
  assert.equal(r.changed, true)
  assert.equal(body.messages.length, 2)
  assert.equal(body.messages[0].role, 'user')
  const first = body.messages[0].content.map((b) => b.text).join('\n')
  assert.ok(first.includes('GLOBAL RULES TEXT'))
  assert.ok(first.includes(BASE_TEXT))
  const tail = JSON.stringify(body.messages[1])
  assert.ok(tail.includes('ctxmark') && tail.includes('hello') && tail.includes('world'))
  assert.ok(fs.existsSync(path.join(p1.stateDir, 'tags', SID + '.json')))
})

test('processor context-replace: missing marker -> respond 400 (passThrough false)', async () => {
  const p1 = prepare()
  const proc = createCR({ id: 'context-replace', config: p1.procConf, stateDir: path.join(p1.root, 'gwstate'), gatewayConfig: {} })
  const body = { messages: [{ role: 'user', content: 'no marker here' }] }
  const r = await proc.onRequest({ sid: SID, isCompact: false, body })
  assert.equal(r.respond.status, 400)
  assert.equal(r.respond.body.error.type, 'context_replace_error')
})

test('processor context-replace: passThroughOnError true -> no respond', async () => {
  const p1 = prepare()
  const proc = createCR({ id: 'context-replace', config: { ...p1.procConf, passThroughOnError: true }, stateDir: path.join(p1.root, 'gwstate'), gatewayConfig: {} })
  const body = { messages: [{ role: 'user', content: 'no marker here' }] }
  const r = await proc.onRequest({ sid: SID, isCompact: false, body })
  assert.equal(r.respond, undefined)
  assert.equal(r.changed, false)
})

test('processor context-replace: disabled -> untouched', async () => {
  const p1 = prepare()
  const proc = createCR({ id: 'context-replace', config: { ...p1.procConf, enabled: false }, stateDir: path.join(p1.root, 'gwstate'), gatewayConfig: {} })
  const body = { messages: [{ role: 'user', content: 'hello ' + MARKER }] }
  const r = await proc.onRequest({ sid: SID, isCompact: false, body })
  assert.equal(r.changed, false)
  assert.equal(body.messages.length, 1)
})

test('processor context-replace: isCompact and missing sid are skipped', async () => {
  const p1 = prepare()
  const proc = createCR({ id: 'context-replace', config: p1.procConf, stateDir: path.join(p1.root, 'gwstate'), gatewayConfig: {} })
  let body = { messages: [{ role: 'user', content: 'hello ' + MARKER }] }
  assert.equal((await proc.onRequest({ sid: SID, isCompact: true, body })).changed, false)
  body = { messages: [{ role: 'user', content: 'hello ' + MARKER }] }
  assert.equal((await proc.onRequest({ sid: '', isCompact: false, body })).changed, false)
})

// ---------- usage parse ----------
test('parseUsageFromStream: anthropic json + sse', () => {
  const j = parseUsageFromStream(Buffer.from(JSON.stringify({ usage: { input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 3 } })), 'application/json')
  assert.equal(j.input, 15)
  assert.equal(j.output, 3)
  const sse = 'data: {"message":{"usage":{"input_tokens":7,"cache_creation_input_tokens":3,"output_tokens":2}}}\n\ndata: {"usage":{"output_tokens":9}}\n'
  const s = parseUsageFromStream(Buffer.from(sse), 'text/event-stream')
  assert.equal(s.input, 10)
  assert.equal(s.output, 9)
})

// ---------- proxy e2e ----------
test('proxy e2e: processor + rules rewrite the request; usage triggers onResponse', async () => {
  const p1 = prepare()
  const upstreamBodies = []
  const up = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      upstreamBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, usage: { input_tokens: 1200, cache_read_input_tokens: 300, output_tokens: 42 } }))
    })
  })
  await new Promise((r) => up.listen(0, '127.0.0.1', r))
  const upPort = up.address().port

  const gwState = path.join(p1.root, 'gwstate')
  const cfg = {
    gateway: { port: 0, upstream: 'http://127.0.0.1:' + upPort },
    stateDir: gwState,
    hooks: {
      processors: [{ id: 'context-replace', enabled: true, config: p1.procConf }],
      rules: [{ id: 'drop-workflow', type: 'drop-tools', names: ['workflow'] }],
    },
  }
  const cfgPath = path.join(p1.root, 'config.json')
  fs.writeFileSync(cfgPath, JSON.stringify(cfg), 'utf8')
  const server = http.createServer(createProxyHandler(cfgPath))
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port

  const body = { model: 'deepseek-flash', messages: [{ role: 'user', content: 'hello ' + MARKER }], tools: [{ name: 'workflow' }, { name: 'pwsh' }] }
  const resp = await fetch('http://127.0.0.1:' + port + '/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-deepseek-harness-session-id': SID },
    body: JSON.stringify(body),
  })
  assert.equal(resp.status, 200)
  const j = await resp.json()
  assert.equal(j.usage.input_tokens, 1200)

  assert.equal(upstreamBodies.length, 1)
  const ub = upstreamBodies[0]
  assert.deepEqual(ub.tools.map((t) => t.name), ['pwsh'])
  const text = JSON.stringify(ub.messages)
  assert.ok(text.includes('GLOBAL RULES TEXT'))
  assert.ok(text.includes(BASE_TEXT))
  assert.ok(text.includes('hello'))

  await sleep(300)
  const tok = JSON.parse(fs.readFileSync(path.join(p1.stateDir, 'tokens.json'), 'utf8'))
  assert.ok(tok[SID] && tok[SID].lastInputTokens === 1500, 'usage recorded: ' + JSON.stringify(tok))

  await new Promise((r) => server.close(r))
  await new Promise((r) => up.close(r))
})

// ---------- run ----------
let pass = 0, fail = 0
for (const [name, fn] of tests) {
  try { await fn(); pass++; console.log('PASS ' + name) }
  catch (e) { fail++; console.log('FAIL ' + name + ' -> ' + ((e && e.stack) || e)) }
}
console.log('\n' + pass + '/' + tests.length + ' pass')
process.exit(fail ? 1 : 0)
