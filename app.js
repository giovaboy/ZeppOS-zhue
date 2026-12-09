import { BaseApp } from '@zeppos/zml/base-app'
import { Screen } from '@zos/sensor'
import { resetDropWristScreenOff, resetPalmScreenOff } from '@zos/display'
import { DEFAULT_USER_SETTINGS } from './utils/constants.js'
import { getLogger } from './utils/logger.js'
import { LOGS, LOG_LEVEL, buildLogs } from './config.js'
import { remoteLogApp } from 'zeppos-logs/watch-app'

const logger = getLogger('zhue-app')
const TTL = 1000 * 5 // 5 seconds
// How long a light page waits for a command sent from the group page: its
// answer can be lost with that page (log 02:20:57: never came, and the light
// page waited for it until closed, a power tap queued behind it)
const IN_FLIGHT_MAX_MS = 5000

// Trace lines in app.js's own code: the build's level, raised by "Detailed
// logs" in the phone's settings page (zeppos-logs onLevel). A variable here,
// not a call: app.js's own methods don't call a module function shared with
// the pages (field-notes.md, "app.js and undefined names")
let LOG_TRACE = buildLogs('trace')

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
    // The Logs box (zeppos-logs: remoteLog / warnLog / devLog, flushLog,
    // logCall, logStart / logClose). Lines wait and go to the phone at quiet
    // moments: a problem at once, a second after a page opens, 40 waiting or
    // the oldest 30 s old, the phone's Mark. Each is numbered and the phone
    // stores it once (a batch in flight across a page change goes again);
    // those left at close go at the next start
    ...remoteLogApp({
      config: LOGS,
      pendingFile: 'pending_log.json',
      onLevel: (trace) => { LOG_TRACE = trace },
      name: 'zhue-remote',
    }),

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
      // The log first ("Detailed logs" as left at the last start; the lines
      // the last run left)
      this.logStart()
      this.remoteLog(`app started (log level ${LOG_LEVEL})${this.messaging ? '' : ', no messaging object: shake timeout left at 5 s'}`)
      this._watchScreen()
    },

    // The phone's pushes: the log's (Detailed logs, Mark's flush) only
    onCall(msg) {
      this.logCall(msg)
    },

    // The screen going off and on, with the page shown and how long it had
    // been open: the screen was seen going off while the app was in use, and
    // the log said nothing. ~60 s after the page opened (setPageBrightTime)
    // is its timeout; anything else, a lowered wrist or a covering palm
    _watchScreen() {
      if (!this.logOn('info')) return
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
      if (this._screen && this._screenCb) {
        try { this._screen.offChange(this._screenCb) } catch (e) {}
      }
      // The pauses of utils/screen.js keepScreenOn
      try { resetDropWristScreenOff() } catch (e) {}
      try { resetPalmScreenOff() } catch (e) {}
      this.remoteLog('app closed')
      this.logClose()
      this.clearAllCache()
      logger.debug('Hue On-Off App cleanup completed')
    }
  })
)