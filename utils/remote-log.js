// Lines for the phone's Logs box, written from pages and their modules. They go
// through the app (zeppos-logs, app.js remoteLogApp): its queue outlives the
// page, and the phone scrubs every line (app-side/log.js) before storing it.
// Shared rule: ../_shared/zeppos-ai-doc/logging.md
//
// Never put in a line: the bridge key or the bridge's address. Say what
// happened with numbers (time, size, count, memory). Guard costly lines
// (memory, sizes) with LOG_TRACE so they cost nothing in other builds.
import { pageLogs, devLog, warnLog } from 'zeppos-logs/watch-page'
import { LOGS, logs } from '../config.js'
import { errorText } from './log-text.js'
import { memoryUsage } from './memory.js'

// devLog: diagnostics (trace); infoLog: the main events (info); warnLog: a
// problem, marked "! " (every build but public releases)
export { devLog, infoLog, warnLog } from 'zeppos-logs/watch-page'

export const LOG_TRACE = logs('trace')

// What a page shows, for its "> page <name> ..." line (info): ids only, not
// the names of the user's rooms and lights
function describe(params) {
  if (!params || params === 'undefined' || params === 'null') return ''
  let p = params
  try { p = typeof params === 'string' ? JSON.parse(params) : params } catch (e) { return '' }
  if (!p || typeof p !== 'object') return ''
  const parts = []
  if (p.groupId !== undefined) parts.push(`${p.groupType || p.kind || 'group'} ${p.groupId}`)
  if (p.lightId !== undefined) parts.push(`light ${p.lightId}`)
  if (p.initialMode) parts.push(`mode ${p.initialMode}`)
  return parts.join(' ')
}

// Every page (each page bundle has its own copy of ZML's BasePage: this
// module, imported by every page, registers the mixin in each): the page
// opened at info, the app told of the page change (the answer to a log
// batch in flight is lost there: it goes again), the waiting lines sent a
// second after it opens. Nothing with LOG_LEVEL 'off'
pageLogs(LOGS).register({ describe })

function app() {
  try { return getApp() } catch (e) { return null }
}

// A page whose opening, build time, requests to the phone and closing reach
// the Logs box: Page(loggedPage('groups', BasePage({ ... }))).
// ZML's BasePage puts `request` on the object it returns, so it is wrapped
// here once instead of at each call: every request gets a line with its time
// (trace), every failure one in every build. With LOG_LEVEL 'off' the page is
// returned untouched.
export function loggedPage(name, options) {
  if (!logs('warn')) return options
  // For the "> page" line (zeppos-logs' mixin reads this.name)
  if (!options.name) options.name = name

  const request = options.request
  if (typeof request === 'function') {
    options.request = function (data, opts) {
      const method = (data && data.method) || '?'
      const t0 = Date.now()
      let sent
      try { sent = request.call(this, data, opts) } catch (e) {
        warnLog(`[${name}] ${method} not sent: ${errorText(e)}`)
        throw e
      }
      return Promise.resolve(sent).then(
        (result) => {
          if (result && result.success === false) {
            warnLog(`[${name}] ${method} answered without success in ${Date.now() - t0}ms: ${errorText(result)}`)
          } else if (LOG_TRACE) {
            devLog(`[${name}] ${method} ok in ${Date.now() - t0}ms`)
          }
          return result
        },
        (e) => {
          warnLog(`[${name}] ${method} failed after ${Date.now() - t0}ms: ${errorText(e)}`)
          throw e
        }
      )
    }
  }

  const build = options.build
  options.build = function (...args) {
    this._logOpenedAt = Date.now()
    const a = app()
    // For the screen's lines (app.js _watchScreen)
    if (a && a.globalData) { a.globalData.pageName = name; a.globalData.pageShownAt = Date.now() }
    const t0 = Date.now()
    let out
    try {
      out = build && build.apply(this, args)
    } catch (e) {
      warnLog(`[${name}] build failed after ${Date.now() - t0}ms: ${errorText(e)}`)
      throw e
    }
    if (LOG_TRACE) {
      const mem = memoryUsage()
      devLog(`[${name}] built in ${Date.now() - t0}ms${mem ? `: ${mem}` : ''}`)
    }
    return out
  }

  // A redraw that throws leaves the page cleared and not drawn again: a black
  // screen with nothing in the log (seen opening a light, a group). Its error
  // gets a line, the widgets left on the page with it; then it is thrown on
  for (const key of ['renderPage', 'render', 'renderUI']) {
    const draw = options[key]
    if (typeof draw !== 'function') continue
    options[key] = function (...args) {
      try {
        return draw.apply(this, args)
      } catch (e) {
        const left = Array.isArray(this.widgets) ? `, ${this.widgets.length} widgets left` : ''
        warnLog(`[${name}] ${key} failed: ${errorText(e)}${left}`)
        throw e
      }
    }
  }

  const onDestroy = options.onDestroy
  options.onDestroy = function (...args) {
    const out = onDestroy && onDestroy.apply(this, args)
    // The screen's lines name no page once it is closed (log 02:22:05: "off on
    // groups" 3 s after groups had closed)
    const ap = app()
    if (ap && ap.globalData && ap.globalData.pageName === name) ap.globalData.pageName = null
    if (LOG_TRACE) {
      const shown = this._logOpenedAt ? ` after ${((Date.now() - this._logOpenedAt) / 1000).toFixed(1)}s` : ''
      devLog(`[${name}] closed${shown}`)
    }
    return out
  }

  return options
}
