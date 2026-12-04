import { BaseApp } from '@zeppos/zml/base-app'
import { writeFileSync, readFileSync, statSync, rmSync } from '@zos/fs'
import { log } from '@zos/utils'
import { Screen } from '@zos/sensor'
import { resetDropWristScreenOff, resetPalmScreenOff } from '@zos/display'
import { getDeviceInfo } from '@zos/device'
// Not from constants.js: the whole of it came along (utils/defaults.js)
import { DEFAULT_USER_SETTINGS } from './utils/defaults.js'
import { getLogger } from './utils/logger.js'
import { logs, logsToPc, LOG_LEVEL, MEMORY_PROBE } from './config.js'
import { createMemoryProbe } from './utils/memory.js'

const logger = getLogger('zhue-app')
const TTL = 1000 * 5 // 5 seconds
// How long a light page waits for a command sent from the group page: its
// answer can be lost with that page (log 02:20:57: never came, and the light
// page waited for it until closed, a power tap queued behind it)
const IN_FLIGHT_MAX_MS = 5000

// ── Remote log (shared rule: ../_shared/zeppos-ai-doc/logging.md) ──
// The remote log's own console: @zos/utils directly, so app.js's own methods
// don't call a module function shared with the pages (field-notes.md,
// "app.js and undefined names")
const remoteConsole = log.getLogger('zhue-remote')
// Log levels of this build (config.js LOG_LEVEL), read once
const LOG_TRACE = logs('trace')
const LOG_INFO = logs('info')
// false only with LOG_LEVEL 'off' (public releases): no line leaves the watch
const LOG_WARN = logs('warn')
// Lines to the PC (config.js LOG_TO_PC): the batches name the watch
const LOG_PC = logsToPc()
// Watch lines waiting at most for the phone (the oldest are dropped)
const REMOTE_LOG_MAX = 100
// A batch unanswered this long is taken as lost: its lines go again. ZML
// hands an answer to its request through @zos/app's message bus, and an
// answer arriving after a page change was lost: the watch lines stopped after
// index → groups until the app closed (zhue, 2026-11-02, watch round trips
// 1.2–2.4 s). The phone skips lines it already stored (by run and number),
// so sending again early costs nothing
const REMOTE_LOG_LOST_MS = 10000
// This run of the app, to number its lines: [run, seq, text] reach the phone
const REMOTE_LOG_RUN = Date.now().toString(36)
// Lines still waiting when the app closes: sent at the next start
const PENDING_LOG_FILE = 'pending_log.json'

// Before each request ZML shakes hands with the phone, 5 s by default: with
// the phone busy, requests failed with "shake timeout". 20 s worked in zeppamp
// and http-buttons (field-notes.md, "Messaging")
const SHAKE_TIMEOUT_MS = 20000
// A request's answer, once sent: 15 s, not ZML's 60. An answer lost with
// its page (a page left before it came) kept that page in memory until then:
// the app went from ~480 to ~750-850 KB for a minute (logs 02:21, 07:05).
// Every request answers in under 3 s in the logs; the bridge search and the
// pairing (10 tries 2 s apart, the link button) ask for longer themselves
// (page/index.js LONG_REQUEST)
const REQUEST_TIMEOUT_MS = 15000

App(
  BaseApp({
    globalData: {
      groupsData: {
        rooms: [],
        zones: [],
        hasLoadedOnce: false,
        _timestamp: 0
      },
      groupDetailCache: {},
      currentTab: null,
      scrollPositions: {
        groups: {
          ROOMS: 0,
          ZONES: 0
        },
        groupDetail: {}
      },
      needsGroupsRefresh: false,
      settings: {
        ...DEFAULT_USER_SETTINGS
      },
      currentLightId: null,
      lightData: {},
      lightsInFlight: {}
    },

    onCreate(options) {
      logger.debug('Hue On-Off App Created')
      // On the app's messaging object; the pages' requests go through it too
      if (this.messaging) {
        this.messaging.shakeTimeout = SHAKE_TIMEOUT_MS
        this.messaging.requestTimeout = REQUEST_TIMEOUT_MS
      }
      this._loadPendingLog()
      this.remoteLog(`app started (log level ${LOG_LEVEL})${this.messaging ? '' : ', no messaging object: shake timeout left at 5 s'}`)
      this._watchScreen()
      if (MEMORY_PROBE) this._probe = createMemoryProbe()
      this.memProbe('app start', { withPerf: true })
    },

    // Memory test (config.js MEMORY_PROBE, TEMPORARY): first the card's lines
    // kept in its file since, then the whole memory now; trace lines
    memProbe(where, opts) {
      const probe = this._probe
      if (!probe) return
      for (const l of probe.take()) this.devLog(`[mem] ${l} (from the card's file)`)
      const l = probe.line('app', where, opts)
      if (l) this.devLog(`[mem] ${l}`)
    },

    // The screen going off and on, with the page shown and how long it had
    // been open: the screen was seen going off while the app was in use, and
    // the log said nothing. ~60 s after the page opened (setPageBrightTime)
    // is its timeout; anything else, a lowered wrist or a covering palm
    _watchScreen() {
      if (!LOG_INFO) return
      try {
        const screen = new Screen()
        this._screenCb = () => {
          const g = this.globalData
          const page = g.pageName || 'no page'
          // No page (closed): no age, it was the closed one's (log 07:07:20)
          const age = g.pageName && g.pageShownAt ? `, ${((Date.now() - g.pageShownAt) / 1000).toFixed(1)}s after it opened` : ''
          this.remoteLog(screen.getStatus() === 2 ? `[screen] off on ${page}${age}` : `[screen] on, on ${page}`)
        }
        screen.onChange(this._screenCb)
        this._screen = screen
      } catch (e) {
        this.warnLog(`[screen] no screen sensor: ${e && e.message ? e.message : e}`)
      }
    },

    // ── Remote log ───────────────────────────────────────────
    // Watch lines sent to the phone's Logs box (settings page, [w] prefix).
    // Three levels: devLog (trace: diagnostics), remoteLog (info: main
    // events), warnLog (problems; none with 'off'). Pages reach them through
    // utils/remote-log.js.

    remoteLog(msg) {
      if (LOG_INFO) this._sendLog(msg)
      else if (LOG_WARN) remoteConsole.log(msg)
    },

    warnLog(msg) {
      if (LOG_WARN) this._sendLog(msg)
    },

    devLog(msg) {
      if (LOG_TRACE) this._sendLog(msg)
      else if (LOG_WARN) remoteConsole.log(msg)
    },

    // Lines carry the watch time (its clock runs ~2 s behind the phone's).
    // If the phone can't be reached they wait (up to REMOTE_LOG_MAX) and go
    // with the next line.
    _sendLog(msg) {
      this._queueLog(msg)
      this._flushRemoteLog()
    },

    // Each line is [run, number, text]: the phone stores a number once
    _queueLog(msg) {
      remoteConsole.log(`[remote] ${msg}`)
      const queue = this._remoteLog || (this._remoteLog = [])
      this._remoteLogSeq = (this._remoteLogSeq || 0) + 1
      queue.push([REMOTE_LOG_RUN, this._remoteLogSeq, `${new Date().toTimeString().slice(0, 8)} ${msg}`])
      if (queue.length > REMOTE_LOG_MAX) queue.splice(0, queue.length - REMOTE_LOG_MAX)
    },

    // One batch at a time; a batch whose request never settles is taken as
    // lost after REMOTE_LOG_LOST_MS (checked on the next line: a timer would
    // die with the page that started it)
    // A page was built (utils/remote-log.js loggedPage): the answer to a
    // batch sent before it won't come. Seen on the device: 5 of 5 batches in
    // flight across a page change got no answer, though the phone had stored
    // them; waiting for REMOTE_LOG_LOST_MS held the lines up to 34 s
    pageChanged() {
      this._remoteLogPageAt = Date.now()
    },

    _flushRemoteLog() {
      const sending = this._remoteLogSending
      const pageChanged = sending && this._remoteLogPageAt && sending.at < this._remoteLogPageAt
      if (sending && (pageChanged || Date.now() - sending.at > REMOTE_LOG_LOST_MS)) {
        this._remoteLog.unshift(...sending.lines)
        this._remoteLogSending = null
        if (pageChanged) {
          // Expected at every page change (the phone always had the lines):
          // counted, said once at close, not a line each
          this._remoteLogResent = (this._remoteLogResent || 0) + 1
        } else if (LOG_TRACE) {
          // No page change: the link itself didn't answer
          this._queueLog(`[log] a batch of ${sending.lines.length} lines got no answer in ${((Date.now() - sending.at) / 1000).toFixed(1)}s without a page change: sent again`)
        }
      }
      if (this._remoteLogSending || !this._remoteLog || !this._remoteLog.length) return
      const lines = this._remoteLog.splice(0)
      const batch = { lines, at: Date.now() }
      this._remoteLogSending = batch
      let sent
      const params = { entries: lines }
      if (LOG_PC) params.device = this._deviceTag()
      try { sent = this.request({ method: 'debug.deviceLog', params }) } catch (e) { sent = Promise.reject(e) }
      Promise.resolve(sent).then(
        () => { if (this._remoteLogSending === batch) { this._remoteLogSending = null; this._flushRemoteLog() } },
        () => { if (this._remoteLogSending === batch) { this._remoteLogSending = null; this._remoteLog.unshift(...lines) } },
      )
    },

    // Lines to the PC (config.js LOG_TO_PC): which watch they come from, for
    // the PC to keep one file per watch: its model and the end of its uuid
    // (getDeviceInfo; the uuid from API 4.2, the model alone before), e.g.
    // amazfit-cheetah-2-ultra-a1b2c3. Only the file's name: the uuid isn't
    // logged
    _deviceTag() {
      if (this._devTag === undefined) {
        let tag = ''
        try {
          const info = getDeviceInfo() || {}
          const model = String(info.deviceName ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24)
          const id = String(info.uuid || '').replace(/[^A-Za-z0-9]/g, '').slice(-6).toLowerCase()
          tag = [model, id].filter(Boolean).join('-')
        } catch (e) {}
        this._devTag = tag
      }
      return this._devTag
    },

    // The lines not confirmed by the phone (waiting, or in a batch still
    // unanswered) go to a small file at close; the phone skips the ones it
    // already has (by run and number, or by text if it restarted since)...
    _savePendingLog() {
      try {
        const sending = this._remoteLogSending
        const lines = [].concat(sending ? sending.lines : [], this._remoteLog || [])
        if (!lines.length) return
        writeFileSync({
          path: PENDING_LOG_FILE,
          data: JSON.stringify(lines.slice(-REMOTE_LOG_MAX)),
          options: { encoding: 'utf8' },
        })
      } catch (e) { /* never throw from the logger */ }
    },

    // ...and are queued again at the next start, marked as from before
    _loadPendingLog() {
      try {
        if (!statSync({ path: PENDING_LOG_FILE })) return
        // A release build after a test one: the lines it left are dropped
        if (!LOG_WARN) { rmSync({ path: PENDING_LOG_FILE }); return }
        const text = readFileSync({ path: PENDING_LOG_FILE, options: { encoding: 'utf8' } })
        rmSync({ path: PENDING_LOG_FILE })
        const lines = JSON.parse(text || '[]')
        if (Array.isArray(lines) && lines.length) {
          this._remoteLog = lines
            .filter((l) => Array.isArray(l) && l.length === 3)
            .map(([run, seq, t]) => [run, seq, `${t} (from the last run)`])
            .slice(-REMOTE_LOG_MAX)
        }
      } catch (e) { /* never throw from the logger */ }
    },

    // ============================================
    // Demo mode: the settings the phone sent (GET_GROUPS userSettings)
    // ============================================
    isDemoMode() {
      // Check if demo_mode flag is set in settings
      // This is populated by the GET_USER_SETTINGS response from app-side
      return this.globalData.settings?.demo_mode === true
    },

    updateSettings(newSettings) {
      logger.debug('Global Store: Updating settings', newSettings)
      this.globalData.settings = {
        ...this.globalData.settings,
        ...newSettings
      }
    },

    getSettings() {
      return this.globalData.settings
    },

    // A light from the cache whatever its age (the color picker patches it
    // with what it sends). An old one used to be deleted here: the light
    // page, back from the picker after more than TTL, found none and showed
    // "Loading" (log 01:42:18, 01:42:28, 01:42:53)
    getLightData(lightId) {
      return this.globalData.lightData[lightId] || null
    },

    // A light from the cache whatever its age, and whether it is still fresh:
    // the light page shows it at once and, when it is old, reads the light
    // again behind it (it used to show "Loading" ~1.5 s each time, e.g. back
    // from the color picker after more than TTL)
    getCachedLight(lightId) {
      const data = this.globalData.lightData[lightId]
      if (!data) return null
      const fresh = this.isDemoMode() || Date.now() - (data._timestamp || 0) <= TTL
      return { light: data, fresh }
    },

    // A command on lights still in flight from the page left behind (group
    // detail), with the state it asks (ison): the light page opened meanwhile
    // shows that state and waits for the answer. It used to show the light
    // as before the tap (off while it was turning on), and a tap on its
    // power sent the state the light already had
    trackLight(lightIds, ison, promise) {
      const inFlight = this.globalData.lightsInFlight
      const entry = { promise, ison, at: Date.now() }
      const clear = () => lightIds.forEach((id) => { if (inFlight[id] === entry) delete inFlight[id] })
      lightIds.forEach((id) => { inFlight[id] = entry })
      promise.then(clear, clear)
      return promise
    },

    // { promise, ison, left } or null; left: how long to wait for it still.
    // Older than IN_FLIGHT_MAX_MS it counts as lost
    lightInFlight(lightId) {
      const inFlight = this.globalData.lightsInFlight
      const entry = inFlight[lightId]
      if (!entry) return null
      const left = IN_FLIGHT_MAX_MS - (Date.now() - entry.at)
      if (left <= 0) {
        delete inFlight[lightId]
        return null
      }
      return { ...entry, left }
    },

    setLightData(lightId, lightData) {
      logger.debug('Global Store: Setting current light data', lightData?.id)
      this.globalData.lightData[lightId] = {
        ...lightData,
        _timestamp: Date.now()
      }
      this.globalData.currentLightId = lightId
    },


    // ============================================
    // The groups list from the cache, flagged expired after TTL (never in demo mode)
    // ============================================
    getGroupsData() {
      const data = this.globalData.groupsData

      // In demo mode, data never expires
      if (this.isDemoMode()) {
        return {
          ...data,
          _isExpired: false  // Always valid in demo mode
        }
      }

      // Normal mode: check expiration
      const age = Date.now() - (data._timestamp || 0)
      const isExpired = age > TTL

      if (isExpired && data.hasLoadedOnce) {
        logger.debug(`Groups cache expired (age: ${Math.round(age / 1000)}s)`)
        this.globalData.needsGroupsRefresh = true
      }

      return {
        ...data,
        _isExpired: isExpired
      }
    },

    setGroupsData(apiData) {
      logger.debug('Global Store: Updating Groups Data')
      if (LOG_TRACE) {
        const demo = apiData.userSettings ? `, demo ${apiData.userSettings.demo_mode === true ? 'on' : 'off'}` : ''
        this.devLog(`[store] groups: ${(apiData.rooms || []).length} rooms, ${(apiData.zones || []).length} zones${demo}`)
      }
      this.globalData.groupsData.rooms = apiData.rooms || []
      this.globalData.groupsData.zones = apiData.zones || []
      this.globalData.groupsData.hasLoadedOnce = true
      this.globalData.groupsData._timestamp = Date.now()
      // Fresh data answers any refresh asked before. The flag stayed up once
      // a light was turned off from its page, and the groups page fetched
      // again what the index had loaded 2 s before (Logs box, 2026-11-02)
      this.globalData.needsGroupsRefresh = false

      // Update settings if present (including demo_mode)
      if (apiData.userSettings) {
        logger.debug('Global Store: Updating User Settings from API')
        this.globalData.settings = {
          ...this.globalData.settings,
          ...apiData.userSettings
        }
      }
    },

    invalidateGroupsCache() {
      logger.debug('Global Store: Invalidating groups cache')
      this.globalData.groupsData._timestamp = 0
      this.globalData.needsGroupsRefresh = true
    },

    // ============================================
    // Whether the groups page fetches again (in demo mode only before the first load)
    // ============================================
    shouldRefreshGroups() {
      // In demo mode, only refresh if we haven't loaded data yet
      if (this.isDemoMode()) {
        return !this.globalData.groupsData.hasLoadedOnce
      }

      // Normal mode: check all refresh conditions
      const needsRefresh = this.globalData.needsGroupsRefresh
      const data = this.globalData.groupsData
      const age = Date.now() - (data._timestamp || 0)
      const isExpired = age > TTL

      return needsRefresh || isExpired || !data.hasLoadedOnce
    },

    // A group detail from the cache whatever its age (the group page patches
    // it after a command). An old one used to be deleted here, and the next
    // return to the group showed "Loading"
    getGroupDetailCache(groupId) {
      return this.globalData.groupDetailCache[groupId] || null
    },

    // A group detail from the cache whatever its age, and whether it is still
    // fresh: the group page shows it at once and, when old, reads it again
    // behind it (it used to show "Loading" ~1 s at every return)
    getCachedGroupDetail(groupId) {
      const data = this.globalData.groupDetailCache[groupId]
      if (!data) return null
      const fresh = this.isDemoMode() || Date.now() - (data._timestamp || 0) <= TTL
      return { data, fresh }
    },

    // A group switched from its own page: the groups list shows it so at
    // once, before its quiet refresh
    setGroupOnInList(groupId, isOn) {
      const gData = this.globalData.groupsData
      const group = [...(gData.rooms || []), ...(gData.zones || [])].find((g) => g.id === groupId)
      if (group) {
        group.anyOn = isOn
        group.on_off = isOn
      }
    },

    setGroupDetailCache(groupId, data) {
      if (data) {
        data._timestamp = Date.now()
      }
      this.globalData.groupDetailCache[groupId] = data
      logger.debug(`Group detail cache set for ${groupId}`)
    },

    // Old, not gone: the group page still shows it at once, and reads it
    // again behind it (a scene used to leave no cache, so "Loading")
    invalidateGroupDetailCache(groupId) {
      logger.debug(`Invalidating group detail cache for ${groupId}`)
      const cached = this.globalData.groupDetailCache[groupId]
      if (cached) cached._timestamp = 0
    },


    setCurrentTab(tabName) {
      logger.debug('Global Store: Setting current tab to', tabName)
      this.globalData.currentTab = tabName
    },

    getCurrentTab() {
      if (this.globalData.currentTab) {
        return this.globalData.currentTab
      }

      if (this.globalData.settings && this.globalData.settings.default_tab) {
        const pref = this.globalData.settings.default_tab
        if (pref === 'ROOMS' || pref === 'ZONES') {
          return pref
        }
      }

      return 'ROOMS'
    },

    setGroupsScrollY(y) {
      const currentTab = this.getCurrentTab()
      logger.debug(`Global Store: Saving groups scroll Y for tab ${currentTab}:`, y)
      this.globalData.scrollPositions.groups[currentTab] = y
    },

    getGroupsScrollY() {
      const currentTab = this.getCurrentTab()
      const y = this.globalData.scrollPositions.groups[currentTab] || 0
      logger.debug(`Global Store: Retrieved groups scroll Y for tab ${currentTab}:`, y)
      return y
    },

    setGroupDetailScrollY(groupId, y) {
      logger.debug(`Global Store: Saving group-detail scroll Y for group ${groupId}:`, y)
      this.globalData.scrollPositions.groupDetail[groupId] = y
    },

    getGroupDetailScrollY(groupId) {
      const y = this.globalData.scrollPositions.groupDetail[groupId] || 0
      logger.debug(`Global Store: Retrieved group-detail scroll Y for group ${groupId}:`, y)
      return y
    },

    setCurrentLightId(id) {
      this.globalData.currentLightId = id
      logger.debug('Global Store: Current Light ID saved:', id)
    },

    getCurrentLightId() {
      return this.globalData.currentLightId
    },

    updateGroupStatusInCache(groupId, isOn) {
      const cachedGroup = this.globalData.groupDetailCache[groupId]

      if (cachedGroup) {
        logger.debug(`Global Store: Patching cache for group ${groupId} -> ${isOn}`)
        cachedGroup.anyOn = isOn

        if (cachedGroup.lights && Array.isArray(cachedGroup.lights)) {
          cachedGroup.lights.forEach(lightInGroup => {
            if (lightInGroup) {
              lightInGroup.ison = isOn
            }
            const individualLightId = lightInGroup.id
            const cachedLight = this.globalData.lightData[individualLightId]

            if (cachedLight) {
              logger.debug(`Global Store: Syncing individual light ${individualLightId} to ${isOn}`)
              cachedLight.ison = isOn
              cachedLight._timestamp = Date.now()
            }
          })
        }

        cachedGroup._timestamp = Date.now()
      }
    },

    updateLightStatusInGroupsCache(lightId, updates) {
      logger.debug(`Global Store: Updating light ${lightId} status to ${JSON.stringify(updates)} in all groups cache`)
      Object.keys(this.globalData.groupDetailCache).forEach(groupId => {
        const cachedGroup = this.globalData.groupDetailCache[groupId]

        if (cachedGroup && cachedGroup.lights) {
          const lightInGroup = cachedGroup.lights.find(l => (l.id === lightId))

          if (lightInGroup) {
            logger.debug(`Global Store: Updating light ${lightId} inside group ${groupId}`)
            Object.assign(lightInGroup, updates)

            const anyOn = cachedGroup.lights.some(l => {
              return !!(l.ison)
            })

            cachedGroup.anyOn = anyOn
            cachedGroup._timestamp = Date.now()
          }
        }
      })

      const gData = this.globalData.groupsData
      if (gData.hasLoadedOnce) {
        let updated = false;
        [...gData.rooms, ...gData.zones].forEach(group => {
          const detail = this.globalData.groupDetailCache[group.id]

          if (detail) {
            group.anyOn = detail.anyOn
            updated = true
          } else if (group.lights && group.lights.includes(lightId)) {
            if (updates.ison) {
              group.anyOn = true
              updated = true
            } else {
              this.globalData.needsGroupsRefresh = true
            }
          }
        })
        if (updated) {
          gData._timestamp = Date.now()
        }
      }
    },

    clearAllCache() {
      logger.debug('Global Store: Clearing all cache data')

      this.globalData.groupsData = {
        rooms: [],
        zones: [],
        hasLoadedOnce: false,
        _timestamp: 0
      }

      this.globalData.groupDetailCache = {}
      this.globalData.lightData = {}
      this.globalData.needsGroupsRefresh = false

      this.globalData.scrollPositions = {
        groups: {
          ROOMS: 0,
          ZONES: 0
        },
        groupDetail: {}
      }

      this.globalData.currentTab = null
      this.globalData.currentLightId = null

      this.globalData.settings = { ...DEFAULT_USER_SETTINGS }

      logger.debug('Global Store: Cache cleared successfully')
    },

    onDestroy(options) {
      logger.debug('Hue On-Off App Destroyed - Cleaning up...')
      // Memory test: when it comes (at the exit, or only at the next start
      // with the card) and what was still loaded
      this.memProbe('app close', { withPerf: true })
      if (this._screen && this._screenCb) {
        try { this._screen.offChange(this._screenCb) } catch (e) {}
      }
      // The pauses of utils/screen.js keepScreenOn
      try { resetDropWristScreenOff() } catch (e) {}
      try { resetPalmScreenOff() } catch (e) {}
      if (this._remoteLogResent) this.devLog(`[log] ${this._remoteLogResent} log batches sent again after a page change (their answers are lost there)`)
      this.remoteLog('app closed')
      this._savePendingLog()
      this.clearAllCache()
      logger.debug('Hue On-Off App cleanup completed')
    }
  })
)