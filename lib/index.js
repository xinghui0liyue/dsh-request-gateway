// dsh-request-gateway 插件入口：DSH 启动时拉起本机请求网关（代理），把 llm provider 的运行时 baseURL 指过来，
// 并起 watchdog 守护；网关进程内再按配置加载钩子（处理器型 + 规则型）。
// 只做「请求中间层」，不做上下文替换等业务；那些由处理器钩子（默认内置 context-replace）或别的插件负责。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { loadConfig } from '../src/config/index.mjs'
import { ensureProxy, readProxyState } from '../src/proxy/loader.mjs'
import { syncRuntimeBaseURL } from '../src/proxy/endpoint.mjs'

export const name = 'request-gateway'
export const inject = []

const WATCHDOG_ENTRY = fileURLToPath(new URL('../src/proxy/watchdog.mjs', import.meta.url))
const SRC_ROOT = fileURLToPath(new URL('../src', import.meta.url))

function nodeCandidates() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return [
    path.join(home, 'dsh-runtimes', 'dsh-next-primary-runtime', 'dependencies', 'node', 'bin', 'node.exe'),
    path.join(home, 'dsh-runtimes', 'dsh-next-primary-runtime', 'dependencies', 'node', 'node.exe'),
  ]
}

function findNode() {
  const env = process.env.DSH_REQUEST_GATEWAY_NODE
  if (env && fs.existsSync(env)) return env
  for (const p of nodeCandidates()) if (fs.existsSync(p)) return p
  return ''
}

function newestSourceMtime(dir = SRC_ROOT) {
  let newest = 0
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) newest = Math.max(newest, newestSourceMtime(p))
      else if (e.name.endsWith('.mjs')) newest = Math.max(newest, fs.statSync(p).mtimeMs)
    }
  } catch {}
  return newest
}

// 热重载/重复 apply 时：只有源码比代理新（改过代码）才强制重启代理，否则复用健康代理。
function shouldForceRestartProxy(stateDir) {
  const st = readProxyState(stateDir)
  if (!st || !st.port) return false
  const started = Date.parse(st.startedAt || '') || 0
  if (!started) return false
  return newestSourceMtime() > started
}

export function apply(ctx, config = {}) {
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const configPath = path.resolve(
    (config && config.configPath) || process.env.DSH_REQUEST_GATEWAY_CONFIG || path.join(dshHome, 'request-gateway', 'config.json'),
  )
  let cfg
  try { cfg = loadConfig(configPath) } catch (e) {
    ctx.logger?.warn?.('[request-gateway] 读取配置失败: ' + ((e && e.message) || e))
    return
  }
  const stateDir = cfg.stateDir

  ;(async () => {
    try {
      const nodePath = findNode()
      const forceRestart = shouldForceRestartProxy(stateDir)
      const r = await ensureProxy({ configPath, nodePath: nodePath || undefined, forceRestart, waitMs: 15000 })
      if (!r.ok) {
        ctx.logger?.warn?.('[request-gateway] 代理未就绪: ' + r.reason)
        return
      }
      ctx.logger?.info?.('[request-gateway] proxy ready port=' + r.port + ' pid=' + r.pid + ' node=' + (nodePath || process.execPath) + ' killed=' + JSON.stringify(r.killed || null))

      // 让 llm provider 的运行时 baseURL 跟着实际代理端口走
      const getLoader = () => { try { return (typeof ctx.get === 'function' ? ctx.get('loader') : null) || ctx.loader || null } catch { return null } }
      const syncMode = (cfg.gateway && cfg.gateway.providerLoadMode) || 'llm-deepseek'
      const syncFallback = !!(cfg.gateway && cfg.gateway.providerFallback)
      const triedText = (tried) => (tried || []).map((t) => t.entryId + ':' + t.reason).join('，') || '无候选'
      let syncAttempt = 0
      const trySync = () => {
        const s = syncRuntimeBaseURL(getLoader(), r.port, { mode: syncMode, fallback: syncFallback })
        if (s.ok) {
          if (s.fallbackUsed) ctx.logger?.warn?.('[request-gateway] 配置的加载方式 ' + syncMode + ' 未命中/失败（' + triedText(s.tried) + '），已改用其它链路 ' + (s.entryId || '?'))
          else if (s.tried && s.tried.some((t) => t.ok === false && !t.fallback)) ctx.logger?.warn?.('[request-gateway] 加载方式 ' + syncMode + ' 前序链路失败（' + triedText(s.tried.filter((t) => !t.ok)) + '），已用 ' + (s.entryId || '?') + '）')
          if (s.changed) ctx.logger?.info?.('[request-gateway] ' + (s.entryId || '?') + ' 运行时 baseURL 改到 ' + s.url + ((s.urls && s.urls.length > 1) ? ' 等 ' + s.urls.length + ' 处' : '') + '（实际端口 ' + r.port + '，配置端口 ' + (cfg.gateway && cfg.gateway.port) + '；只改运行期，未写盘）')
          else ctx.logger?.info?.('[request-gateway] ' + (s.entryId || '?') + ' 运行时 baseURL 已是 ' + s.url)
          return
        }
        if (s.reason === 'no-entry' && syncAttempt < 5) {
          syncAttempt++
          const t = setTimeout(trySync, 2000)
          if (t && typeof t.unref === 'function') t.unref()
          return
        }
        ctx.logger?.warn?.('[request-gateway] 运行时 baseURL 同步失败（加载方式 ' + syncMode + '，fallback=' + syncFallback + '，已尝试：' + triedText(s.tried) + '；reason=' + s.reason + (s.oldURL ? ' old=' + s.oldURL : '') + (s.message ? ' err=' + s.message : '') + '）')
      }
      trySync()

      if (!cfg.watchdog || cfg.watchdog.enabled !== false) {
        try {
          // 热重载/重复 apply：先停掉同一个 DSH 进程留下的旧 watchdog，避免叠加
          const wdStatePath = path.join(stateDir, 'watchdog.json')
          try {
            const prev = JSON.parse(fs.readFileSync(wdStatePath, 'utf8'))
            if (prev && Number(prev.parent) === process.pid && Number(prev.pid) > 0 && Number(prev.pid) !== process.pid) {
              try { process.kill(Number(prev.pid)) } catch {}
              ctx.logger?.info?.('[request-gateway] stopped old watchdog pid=' + prev.pid)
            }
          } catch {}
          const wd = spawn(nodePath || process.execPath, [WATCHDOG_ENTRY, '--config', configPath, '--parent', String(process.pid)], {
            detached: true, windowsHide: true, stdio: 'ignore', env: process.env,
          })
          wd.unref()
          try {
            fs.mkdirSync(stateDir, { recursive: true })
            fs.writeFileSync(wdStatePath, JSON.stringify({ pid: wd.pid || 0, parent: process.pid, startedAt: new Date().toISOString() }), 'utf8')
          } catch {}
          ctx.logger?.info?.('[request-gateway] watchdog started pid=' + (wd.pid || '?'))
          if (typeof ctx.effect === 'function') {
            try {
              ctx.effect(() => () => {
                try { if (wd && !wd.killed) wd.kill() } catch {}
                try {
                  const cur = JSON.parse(fs.readFileSync(wdStatePath, 'utf8'))
                  if (cur && Number(cur.pid) === Number(wd.pid)) fs.rmSync(wdStatePath, { force: true })
                } catch {}
              }, 'request-gateway: watchdog')
            } catch {}
          }
        } catch (e) {
          ctx.logger?.warn?.('[request-gateway] 启动 watchdog 失败: ' + ((e && e.message) || e))
        }
      }
    } catch (e) {
      ctx.logger?.warn?.('[request-gateway] 启动代理异常: ' + ((e && e.message) || e))
    }
  })()
}
