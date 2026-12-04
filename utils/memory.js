// The app's memory, for trace lines (getPerformance, API 4.0; this app is
// compatible down to 3.0, where the export is missing: '' then). The limit an
// app meets is the system's memory, not a share per app (field-notes.md,
// "Memory").
import { getPerformance } from '@zos/app'
import { readFileSync, writeFileSync, statSync } from '@zos/fs'
import { errorText } from './log-text.js'
import { MEMORY_PROBE } from '../config.js'

// app.json appId: the app's entry in the list of running apps
const APP_ID = 1102239
const KB = (n) => Math.round((n || 0) / 1024)

// "mem 312 KB (peak 480), system 3100/5120 KB", or '' when not available
export function memoryUsage() {
  try {
    if (typeof getPerformance !== 'function') return ''
    const memory = getPerformance('memory')
    const m = memory && memory.memory
    if (!m) return ''
    const apps = m.app || []
    const app = apps.find((a) => Number(a.appid) === APP_ID) || (apps.length === 1 ? apps[0] : null)
    let line = app ? `mem ${KB(app.used)} KB (peak ${KB(app.peak)})` : 'mem: app not listed'
    if (m.system) line += `, system ${KB(m.system.used)}/${KB(m.system.total)} KB`
    return line
  } catch (e) {
    return `mem: ${errorText(e)}`
  }
}

// ── Memory test (config.js MEMORY_PROBE, TEMPORARY) ─────────────────────────
// The whole of getPerformance('memory'): the system's used / total, what no
// listed app accounts for, every app (id, used, peak, every module, heaviest
// first, named with its folder: page/index, app-widget/index), every leaking
// entry with its modules; and this app's load times per module
// (getPerformance('perf'): eval, onInit, build, in ms). The card can't reach
// the phone: its lines wait in PROBE_FILE, and the app sends them with its
// next probe (app.js memProbe).
//
// One factory, everything local to it: app.js calls it once (field-notes.md,
// "app.js and undefined names": a function imported from a module shared
// with the pages once resolved to something else inside an app.js method)
const PROBE_FILE = 'mem_probe.txt'
// Card lines kept at most in the file (each ~1-2 KB)
const PROBE_MAX = 24

export function createMemoryProbe() {
  const two = (n) => String(n).padStart(2, '0')
  const clock = () => {
    const d = new Date()
    return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`
  }

  // A module's name with its folder: the path after the app's folder, else
  // its last 3 parts
  const moduleName = (file) => {
    const parts = String(file || '?').replace(/\.(js|bin)$/, '').split('/').filter(Boolean)
    const at = parts.indexOf(String(APP_ID))
    return (at >= 0 ? parts.slice(at + 1) : parts.slice(-3)).join('/')
  }
  const modules = (list) => (list || []).slice()
    .sort((a, b) => (b.used || 0) - (a.used || 0))
    .map((x) => `${moduleName(x.file)} ${KB(x.used)}${x.peak != null ? `/${KB(x.peak)}` : ''}`)
    .join(', ')

  function snapshot() {
    try {
      if (typeof getPerformance !== 'function') return 'mem: no getPerformance (API < 4.0)'
      const m = getPerformance('memory')
      const mem = m && m.memory
      if (!mem) return 'mem: not available'
      const sys = mem.system || {}
      const apps = mem.app || []
      const listed = apps.reduce((n, a) => n + (a.used || 0), 0)
      const appText = apps.map((a) => `${a.appid}${Number(a.appid) === APP_ID ? ' (this)' : ''} ${KB(a.used)} KB peak ${KB(a.peak)}${a.modules && a.modules.length ? ` [${modules(a.modules)}]` : ''}`).join('; ') || 'none'
      const leaking = (mem.leaking || []).map((l) => `${l.appid} ${KB(l.used)} KB${l.modules && l.modules.length ? ` [${modules(l.modules)}]` : ''}`).join('; ') || 'none'
      return `system ${KB(sys.used)}/${KB(sys.total)} KB, not listed ${KB((sys.used || 0) - listed)} KB; apps: ${appText}; leaking: ${leaking}`
    } catch (e) {
      return `mem: ${errorText(e)}`
    }
  }

  // This app's modules' load times (ms): "app-widget/index eval 120 init 3 build 85"
  function perf() {
    try {
      if (typeof getPerformance !== 'function') return ''
      const p = getPerformance('perf')
      const list = [].concat((p && p.perf) || []).find((x) => x && Number(x.appid) === APP_ID) || [].concat((p && p.perf) || [])[0]
      if (!list || !list.modules) return ''
      return list.modules.map((x) => {
        const t = [['eval', x.evalTime], ['create', x.createTime], ['init', x.initTime], ['build', x.buildTime]]
          .filter(([, v]) => typeof v === 'number').map(([k, v]) => `${k} ${v}`).join(' ')
        return `${moduleName(x.file)} ${t}`
      }).join(', ')
    } catch (e) {
      return `perf: ${errorText(e)}`
    }
  }

  // "12:03:44 [card] build in 85ms: system …" ('' with the probe off).
  // withPerf: the modules' load times too
  function line(who, where, { withPerf = false } = {}) {
    if (!MEMORY_PROBE) return ''
    const mem = snapshot()
    const times = withPerf ? perf() : ''
    return `${clock()} [${who}] ${where}: ${mem}${times ? `; perf: ${times}` : ''}`
  }

  // The card's lines: to the file (the snapshot taken before the file is read)
  function keep(text) {
    if (!MEMORY_PROBE || !text) return
    try {
      let old = ''
      try { if (statSync({ path: PROBE_FILE })) old = readFileSync({ path: PROBE_FILE, options: { encoding: 'utf8' } }) || '' } catch (e) {}
      const lines = old ? old.split('\n') : []
      lines.push(text)
      writeFileSync({ path: PROBE_FILE, data: lines.slice(-PROBE_MAX).join('\n'), options: { encoding: 'utf8' } })
    } catch (e) { /* never throw from the probe */ }
  }

  // The card's lines kept since, the file then emptied
  function take() {
    if (!MEMORY_PROBE) return []
    try {
      if (!statSync({ path: PROBE_FILE })) return []
      const text = readFileSync({ path: PROBE_FILE, options: { encoding: 'utf8' } }) || ''
      if (!text) return []
      writeFileSync({ path: PROBE_FILE, data: '', options: { encoding: 'utf8' } })
      return text.split('\n').filter(Boolean)
    } catch (e) {
      return []
    }
  }

  return { line, keep, take }
}
