import { BasePage } from '@zeppos/zml/base-page'
import { loggedPage, infoLog } from '../utils/remote-log.js'
import { createWidget, deleteWidget } from '@zos/ui'
import { stopPulses } from '../utils/pulse.js'
import { push } from '@zos/router'
import { connectStatus } from '@zos/ble'
import { renderMainWidgets } from 'zosLoader:./index.[pf].layout.js'
import { getText } from '@zos/i18n'
import { keepScreenOn } from '../utils/screen.js'
import { getLogger } from '../utils/logger.js'
import { cardLightIds, rememberLights, rememberGroups, clearCardIfReset, clearCardIfHomeChanged } from '../utils/shortcuts.js'

const STATES = {
  LOADING: 'LOADING',
  SEARCHING_BRIDGE: 'SEARCHING_BRIDGE',
  WAITING_FOR_PRESS: 'WAITING_FOR_PRESS',
  FETCHING_DATA: 'FETCHING_DATA',
  ERROR: 'ERROR',
  BT_ERROR: 'BT_ERROR',
  SUCCESS: 'SUCCESS'
}

// The bridge search and the pairing (10 tries 2 s apart while the link
// button waits) take longer than the app's 15 s for an answer
// (app.js REQUEST_TIMEOUT_MS)
const LONG_REQUEST = { timeout: 60000 }

const logger = getLogger('zhue-index-page')
const app = getApp()

Page(
  loggedPage('index', BasePage({
    state: {
      currentState: STATES.LOADING,
      error: null
    },

    widgets: [],
    btCheckInterval: null,

    // 🐛 Debug flag - imposta true per vedere logs dettagliati
    DEBUG_MODE: false,

    onInit() {
      logger.debug('index page onInit')
      // BasePage shares `state` between instances of this page (the widget's
      // header opens it again): every start begins at LOADING
      this.state.currentState = STATES.LOADING
      this.state.error = null
      this.widgets = []
      this.btCheckInterval = null
    },

    build() {
      logger.log('Building index page')
      // Memory test (config.js MEMORY_PROBE, TEMPORARY)
      app.memProbe('index shown')
      keepScreenOn('index')
      this.checkBluetoothConnection()
    },

    // --- BLUETOOTH CHECK ---

    checkBluetoothConnection() {
      logger.log('Checking Bluetooth connection...')

      if (!connectStatus()) {
        logger.warn('Bluetooth not connected')
        this.setState(STATES.BT_ERROR, {
          error: getText('BT_NOT_CONNECTED')
        })
        this.startBluetoothMonitoring()
      } else {
        logger.log('Bluetooth connected')
        this.renderPage()
        this.checkInitialConnection()
      }
    },

    startBluetoothMonitoring() {
      if (this.btCheckInterval) {
        clearInterval(this.btCheckInterval)
      }

      this.btCheckInterval = setInterval(() => {
        if (connectStatus()) {
          logger.log('Bluetooth reconnected!')
          this.stopBluetoothMonitoring()
          this.setState(STATES.LOADING)
          this.checkInitialConnection()
        }
      }, 5000)
    },

    stopBluetoothMonitoring() {
      if (this.btCheckInterval) {
        clearInterval(this.btCheckInterval)
        this.btCheckInterval = null
      }
    },

    // --- STATE MANAGEMENT ---

    setState(newState, data = {}) {
      if (this.DEBUG_MODE) {
        logger.log(`State transition: ${this.state.currentState} -> ${newState}`)
      }
      // The start-up path (Bluetooth, bridge search, pairing, data): one line
      // per step, with the time since the page opened
      const since = this._logOpenedAt ? ` at ${Date.now() - this._logOpenedAt}ms` : ''
      infoLog(`[index] ${this.state.currentState} → ${newState}${since}${data.error ? `: ${data.error}` : ''}`)

      this.state.currentState = newState

      if (data.error) this.state.error = data.error

      this.renderPage()
    },

    clearAllWidgets() {
      // The loading dot's animation (utils/pulse.js), with its widget
      stopPulses(this)
      this.widgets.forEach(w => {
        try { deleteWidget(w) } catch (e) {
          logger.error('Delete widget:', e)
        }
      })
      this.widgets = []
    },

    createTrackedWidget(type, props) {
      const w = createWidget(type, props)
      this.widgets.push(w)
      return w
    },

    // --- API/NETWORK LOGIC ---

    checkInitialConnection() {
      if (!connectStatus()) {
        this.setState(STATES.BT_ERROR, {
          error: getText('BT_NOT_CONNECTED')
        })
        this.startBluetoothMonitoring()
        return
      }

      logger.log('Checking initial connection...')
      // One round trip: the phone checks the bridge and brings its groups
      // (it was a check, then a second request for the groups)
      // The card's lights go with it: the phone sends their states back
      this.request({ method: 'START', params: { cardLightIds: cardLightIds() } })
        .then(result => {
          // Cleared on the phone since: the card goes too
          clearCardIfReset(result && result.resetAt)
          if (result.connected && result.data) {
            // The demo turned on or off since: the card goes too
            clearCardIfHomeChanged(result.data.userSettings && result.data.userSettings.demo_mode === true ? 'demo' : 'bridge')
            app.setGroupsData(result.data)
            // The shortcut card's lights as they are now (each app start)
            if (result.cardLights) rememberLights(result.cardLights.map((l) => [l.id, l]))
            // ...and its groups: their states are in the groups of the reply
            rememberGroups([...(result.data.rooms || []), ...(result.data.zones || [])].map((g) => [g.id, g]))
            this.setState(STATES.SUCCESS)
          } else {
            this.setState(STATES.SEARCHING_BRIDGE)
            this.startBridgeSearch()
          }
        })
        .catch(err => {
          logger.error('Initial connection check failed:', err)
          this.setState(STATES.SEARCHING_BRIDGE)
          this.startBridgeSearch()
        })
    },

    startBridgeSearch() {
      if (!connectStatus()) {
        this.setState(STATES.BT_ERROR, {
          error: getText('BT_NOT_CONNECTED') || 'Bluetooth connection required'
        })
        this.startBluetoothMonitoring()
        return
      }

      this.request({ method: 'DISCOVER_BRIDGES' }, LONG_REQUEST)
        .then(result => {
          if (result.success && result.bridges?.length > 0) {
            this.setState(STATES.WAITING_FOR_PRESS)
            this.startPairing()
          } else {
            this.setState(STATES.ERROR, { error: getText('BRIDGE_NOT_FOUND') })
          }
        })
        .catch(err => {
          this.setState(STATES.ERROR, { error: err.message || getText('DISCOVERY_FAILED') })
        })
    },

    startPairing() {
      this.request({ method: 'PAIR' }, LONG_REQUEST)
        .then(result => {
          if (result.success) {
            this.setState(STATES.FETCHING_DATA)
            this.fetchAllData()
          } else {
            this.setState(STATES.ERROR, { error: result.message || getText('PAIRING_FAILED') })
          }
        })
        .catch(err => {
          this.setState(STATES.ERROR, { error: err.message || getText('PAIRING_FAILED') })
        })
    },

    fetchAllData() {
      this.request({ method: 'GET_GROUPS' })
        .then(result => {
          if (result.success && result.data) {
            // Salva nel Global Store
            app.setGroupsData(result.data)

            const totalGroups = (result.data.rooms?.length || 0) + (result.data.zones?.length || 0)
            logger.log(`Loaded ${totalGroups} groups (${result.data.rooms?.length || 0} rooms, ${result.data.zones?.length || 0} zones)`)

            this.setState(STATES.SUCCESS)
          } else {
            this.setState(STATES.ERROR, { error: getText('FAILED_TO_FETCH_DATA') })
          }
        })
        .catch(err => {
          this.setState(STATES.ERROR, { error: err.message || getText('FAILED_TO_FETCH_DATA') })
        })
    },

    retry() {
      if (!connectStatus()) {
        this.setState(STATES.BT_ERROR, {
          error: getText('BT_NOT_CONNECTED')
        })
        this.startBluetoothMonitoring()
        return
      }

      this.state.error = null
      this.setState(STATES.SEARCHING_BRIDGE)
      this.startBridgeSearch()
    },

    navigateToGroups() {
      logger.log('Navigating to groups page')
      this.stopBluetoothMonitoring()

      push({
        url: 'page/groups'
      })
    },

    // --- UI RENDERING ---

    renderPage() {
      // Loaded: on to the groups, the loading screen left as it is until the
      // groups page draws (onDestroy clears it). Cleared first, the screen
      // stayed black while the groups page was built (~0.3 s, after every
      // start); the other pages don't clear before leaving
      if (this.state.currentState === STATES.SUCCESS) {
        this.navigateToGroups()
        return
      }

      this.clearAllWidgets()

      renderMainWidgets(this, this.state, {
        retryFunc: () => this.retry()
      })
    },

    onDestroy() {
      logger.debug('index page onDestroy')
      // Memory test: when the page under groups goes (at the exit, or later)
      app.memProbe('index closed')
      this.stopBluetoothMonitoring()
      this.clearAllWidgets()
      // Cancel all ongoing operations in app-side
      try {
        // Pairing loop, bridge discovery and data fetch in one request: the
        // page is going, its answer is lost anyway (field-notes.md,
        // "Messaging"), and each request in flight costs ~10 KB
        this.request({ method: 'CANCEL_ALL' })
          .catch(err => logger.debug('Cancel all failed:', err))

      } catch (e) {
        // If request() itself throws, ignore it
        logger.debug('Could not send cancellation requests:', e)
      }
    }
  }))
)
