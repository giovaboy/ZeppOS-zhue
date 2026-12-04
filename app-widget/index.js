// app-widget/index.js
import { createWidget, widget, text_style, deleteWidget, align, getAppWidgetSize, setAppWidgetSize } from '@zos/ui'
import { localStorage } from '@zos/storage'
import { push } from '@zos/router'
import { px } from '@zos/utils'
import { getText } from '@zos/i18n'
import { COLORS, MAX_WIDGET_SHORTCUTS, WIDGET_SHORTCUTS_KEY, DEFAULT_WIDGET_SHORTCUTS, lightIconName, ICON_IMAGE_SIZE, CARD_STATE_FRESH_MS, getGroupIconPath, btnPressColor } from '../utils/constants'
import { getLogger } from '../utils/logger.js'
import { MEMORY_PROBE } from '../config.js'
import { createMemoryProbe } from '../utils/memory.js'

const logger = getLogger('zhue-app-widget')

// Memory test (config.js MEMORY_PROBE, TEMPORARY): the card can't reach the
// phone, its lines wait in a file the app sends at its next probe
const probe = MEMORY_PROBE ? createMemoryProbe() : null
const cardProbe = (where, opts) => { if (probe) probe.keep(probe.line('card', where, opts)) }
cardProbe('module loaded')
let { w: WIDGET_W, radius: WIDGET_RADIUS } = getAppWidgetSize()

// Layout constants
const COLUMNS = 3
const HEADER_H = px(40)
// Margins (Zepp, cards: 16 px between a card's content and its edges; as
// zeppamp's card): above the header and below the last row. The header and
// the shortcuts were 6 px apart, the app's button easy to hit for a switch
const PADDING_Y = px(16)
const HEADER_GAP = px(16)

// A shortcut: a tile with the light's icon (a 70 px mask, ICON_IMAGE_SIZE),
// its name under it
const ICON_SIZE = px(80) // the tile
// Round, as the app's tiles (the light's page, quick-toggle). The 70 px
// mask is a #333333 square: its corners would show past a circle that
// small, on the system's card background. Drawn at CARD_ICON, the largest
// square inside the circle (less its edge), its corners stay on the tile's
// own #333333. A bigger circle with the full mask made the card taller than
// the screen with 3 rows (Zepp: a card no taller than one screen)
const TILE_RADIUS = ICON_SIZE / 2
const CARD_ICON = Math.floor((ICON_SIZE - px(2)) / Math.SQRT2)
// An unknown state (not seen for CARD_STATE_FRESH_MS) says so: a "?" inside
// the circle, under a smaller icon raised to make room (its corners still in
// the circle). It was a tile with no ring, hard to tell from one that is off
// (a grey ring): the user chose this among six places for a "?". The icon
// keeps the grey of off: darker (#444), smaller, it was hard to make out
const UNKNOWN_ICON = Math.round(ICON_SIZE * 44 / 80)
const UNKNOWN_RAISE = Math.round(ICON_SIZE * 7 / 80)
const TEXT_SIZE = px(18)
const TEXT_H = (TEXT_SIZE + px(8)) * 2  // Enough for 2 lines of text
const BUTTON_H = ICON_SIZE + TEXT_H  // 80 + 52
const BUTTON_GAP_X = px(8)
const BUTTON_GAP_Y = 0//px(1)
const PADDING_X = px(10)// Internal padding

let AVAILABLE_W
let BUTTON_W
let WIDGET_MARGIN  // Distance from screen edge to widget area

// The hint of an empty card: a message, 24 px (zeppamp's scale, ours: messages
// 24, nothing under 20; it was 20, small on the card), on up to 3 lines
const HINT_TEXT_SIZE = px(24)
const NO_BUTTONS_TEXT_HINT_H = px(110)

// Minimum widget height (header + hint text, no shortcuts)
const MIN_WIDGET_H = PADDING_Y + HEADER_H + HEADER_GAP + NO_BUTTONS_TEXT_HINT_H + PADDING_Y

// Colors
// The ring of an entry that is off
const CARD_OFF_RING = 0x777777


// Internal padding (configurable)
//const INTERNAL_PADDING_X = px(10)

function recalculateLayout() {
  const appWidgetSize = getAppWidgetSize()
  WIDGET_W = appWidgetSize.w
  WIDGET_RADIUS = appWidgetSize.radius
  WIDGET_MARGIN = appWidgetSize.margin || 0  // Distance from screen edge to widget
  // Widget content area
  AVAILABLE_W = WIDGET_W - (PADDING_X * 2)
  BUTTON_W = Math.floor((AVAILABLE_W - (BUTTON_GAP_X * (COLUMNS - 1))) / COLUMNS)

  logger.debug('Layout recalculated:', {
    WIDGET_W,
    WIDGET_RADIUS,
    WIDGET_MARGIN,
    PADDING_X,
    AVAILABLE_W,
    BUTTON_W
  })
}

// The card's widgets, to delete them. A module variable: kept in the card's
// options (`widgets: []`), `this.widgets = []` in clearAllWidgets didn't
// empty the list read afterwards: it grew by every widget at each show (19,
// 38 … 114), the deleting 12 → 40 ms, the module +2 KB a show (memory test,
// 2026-12-04)
let cardWidgets = []

// What the card shows (drawKey): drawn again only when it changes. Each show
// (onResume) deleted and drew everything again: 153-191 ms, ~120 of them the
// drawing (19 widgets, 3 entries), the card being on screen meanwhile
let drawnKey = ''

// An entry's state counts while confirmed less than CARD_STATE_FRESH_MS ago;
// older, it shows as unknown
const isFresh = (s, now) => typeof s.at === 'number' && now - s.at < CARD_STATE_FRESH_MS

// What the card shows of its entries, and what their taps send: for each,
// its kind and id, name, icon, and state (on in a color, off, unknown: an
// old state turns unknown with time alone). Not the stored text: the app
// confirms unchanged states by writing their time again, and the first show
// after using the app drew the same card again (163 ms)
function drawKey(entries) {
  const now = Date.now()
  return JSON.stringify(entries.map((s) => {
    const fresh = isFresh(s, now)
    const state = fresh && s.ison === true ? `on ${s.color}` : fresh && s.ison === false ? 'off' : '?'
    return [s.kind || 'light', s.lightId ?? s.groupId, s.name || s.lightName || '', tileIcon(s), state]
  }))
}

// A tile's icon: a light's model's, a group's room / zone class's
function tileIcon(s) {
  return s.kind === 'group' ? getGroupIconPath(s.groupClass || 'Other') : `icons/${lightIconName(s)}.png`
}

AppWidget({
  state: {
    shortcuts: [...DEFAULT_WIDGET_SHORTCUTS],
    configuredShortcuts: [],
  },

  build() {
    logger.debug('Widget build')
    const t0 = Date.now()
    recalculateLayout()

    // Load shortcuts from device localStorage
    const tRead = Date.now()
    const key = this.loadShortcuts()
    const readMs = Date.now() - tRead

    logger.debug('Configured shortcuts:', this.state.configuredShortcuts.length)

    // Render UI
    const tDraw = Date.now()
    this.draw(key)
    if (probe) cardProbe(`build in ${Date.now() - t0}ms (localStorage read ${readMs}ms, draw ${Date.now() - tDraw}ms, ${cardWidgets.length} widgets, ${this.state.configuredShortcuts.length} shortcuts)`, { withPerf: true })
  },

  // The entries again (the app may have changed them, or their states): drawn
  // again only if what the card shows changed
  onResume() {
    logger.debug('Widget onResume')
    const t0 = Date.now()
    const key = this.loadShortcuts()
    const readMs = Date.now() - t0
    if (key === drawnKey && cardWidgets.length) {
      if (probe) cardProbe(`onResume in ${Date.now() - t0}ms (localStorage read ${readMs}ms, unchanged: not drawn again, ${cardWidgets.length} widgets)`)
      return
    }
    const tDraw = Date.now()
    this.draw(key)
    if (probe) cardProbe(`onResume in ${Date.now() - t0}ms (localStorage read ${readMs}ms, changed: draw ${Date.now() - tDraw}ms with the clearing, ${cardWidgets.length} widgets)`)
  },

  // Memory test only (config.js MEMORY_PROBE, TEMPORARY)
  onPause() {
    cardProbe('onPause')
  },

  // Everything deleted and drawn again for `key` (drawKey)
  draw(key) {
    this.clearAllWidgets()
    recalculateLayout()
    const widgetHeight = this.calculateWidgetHeight()
    setAppWidgetSize({ h: widgetHeight })
    logger.debug('Widget height set to:', widgetHeight)
    this.render()
    drawnKey = key
  },

  // The entries from localStorage into state (none stored: an empty card),
  // and what the card shows of them (drawKey)
  loadShortcuts() {
    let stored = null
    try {
      stored = localStorage.getItem(WIDGET_SHORTCUTS_KEY)
      const parsed = stored ? JSON.parse(stored) : null
      if (Array.isArray(parsed)) {
        while (parsed.length < MAX_WIDGET_SHORTCUTS) {
          parsed.push({ lightId: null, lightName: null })
        }
        this.state.shortcuts = parsed.slice(0, MAX_WIDGET_SHORTCUTS)
        logger.debug('Widget: Loaded shortcuts:', this.state.shortcuts.length)
      } else if (!stored) {
        // Emptied from a light's page (held BACK): the card kept the
        // entries it had read before
        this.state.shortcuts = DEFAULT_WIDGET_SHORTCUTS.map((s) => ({ ...s }))
      }
    } catch (e) {
      logger.error('Widget: Failed to load shortcuts:', e)
    }
    // A light (lightId) or a group (kind 'group', groupId); empty slots have neither
    this.state.configuredShortcuts = this.state.shortcuts.filter(s => s && (s.lightId != null || s.groupId != null))
    return drawKey(this.state.configuredShortcuts)
  },

  calculateWidgetHeight() {
    const numConfigured = this.state.configuredShortcuts.length

    if (numConfigured === 0) {
      return MIN_WIDGET_H
    }

    const rows = Math.ceil(numConfigured / COLUMNS)
    // The names' 2 lines (TEXT_H) end with their own room: the bottom margin
    // less that
    const height = PADDING_Y + HEADER_H + HEADER_GAP +
      (rows * BUTTON_H) +
      ((rows - 1) * BUTTON_GAP_Y) +
      Math.max(0, PADDING_Y - px(8))

    return height
  },

  render() {
    let currentY = PADDING_Y
    const numConfigured = this.state.configuredShortcuts.length

    // ==========================================
    // HEADER - the app's button: a purple pill, centered (a grey row as wide
    // as the card, then the pill on the left, were tried)
    // ==========================================
    this.createTrackedWidget(widget.BUTTON, {
      x: WIDGET_MARGIN + Math.round((WIDGET_W - px(100)) / 2),
      y: currentY,
      w: px(100),
      h: HEADER_H,
      text: 'zhue',
      text_size: px(24),
      radius: HEADER_H / 2,
      normal_color: COLORS.activeTab,
      press_color: btnPressColor(COLORS.activeTab),
      click_func: () => this.openApp()
    })

    currentY += HEADER_H + HEADER_GAP

    // ==========================================
    // NO SHORTCUTS MESSAGE
    // ==========================================
    if (numConfigured === 0) {
      logger.debug('No shortcuts configured, showing header only')

      this.createTrackedWidget(widget.TEXT, {
        x: WIDGET_MARGIN + PADDING_X,
        y: currentY,
        w: AVAILABLE_W,
        h: NO_BUTTONS_TEXT_HINT_H,
        color: COLORS.textSubtitle || 0xaaaaaa,
        text_size: HINT_TEXT_SIZE,
        align_h: align.CENTER_H,
        align_v: align.CENTER_V,
        text_style: text_style.WRAP,
        text: getText('WIDGET_NOT_CONFIGURED') || 'Add lights from their page in zhue'
      })
      return
    }

    // ==========================================
    // SHORTCUT BUTTONS - Icon + Text layout
    // ==========================================
    for (let i = 0; i < numConfigured; i++) {
      const row = Math.floor(i / COLUMNS)
      const col = i % COLUMNS

      // Calcola posizione centrata nella cella
      // X starts from: screen edge (0) + margin + internal padding
      const cellX = WIDGET_MARGIN + PADDING_X + (col * (BUTTON_W + BUTTON_GAP_X))
      const cellY = currentY + (row * (BUTTON_H + BUTTON_GAP_Y))

      // Centra l'icona nella cella
      const iconX = cellX + (BUTTON_W - ICON_SIZE) / 2
      const iconY = cellY

      const shortcut = this.state.configuredShortcuts[i]
      const buttonText = this.truncateName(shortcut.name || shortcut.lightName || 'Light', 60)

      logger.debug(`Button ${i}: row=${row}, col=${col}, cellX=${cellX}, iconX=${iconX}`)

      this.renderShortcutTile(iconX, iconY, shortcut)

      // TESTO sotto l'icona
      this.createTrackedWidget(widget.TEXT, {
        x: cellX,
        y: iconY + ICON_SIZE,  // Sotto l'icona
        w: BUTTON_W,
        h: TEXT_H,
        color: COLORS.text || 0xffffff,
        text_size: TEXT_SIZE,
        align_h: align.CENTER_H,
        align_v: align.TOP,
        text_style: text_style.WRAP,
        text: buttonText
      })
    }
  },

  // The light as zhue last saw it (utils/shortcuts.js; the card can't ask
  // the phone): its model's icon over its color with a green ring while on,
  // grey with a grey ring while off, as on the light's page. Only while the
  // state was confirmed less than CARD_STATE_FRESH_MS ago (an app start, a
  // tap on the card, the light seen in the app): older, it is unknown, grey
  // with no ring (the lights may have changed meanwhile). The icon is a
  // #333333 mask: it sits on a round tile of that grey, whatever the card's
  // own background (#303030 in the simulator), small enough for its corners
  // to stay on it (CARD_ICON). The tile doesn't darken when pressed (the
  // mask's square would show): a button over it darkens all of it while
  // pressed; the tap opens quick-toggle at once
  renderShortcutTile(x, y, shortcut) {
    const box = { x, y, w: ICON_SIZE, h: ICON_SIZE }
    const passThrough = (w) => { try { w.setEnable(false) } catch (e) {} return w }
    passThrough(this.createTrackedWidget(widget.FILL_RECT, {
      ...box,
      radius: TILE_RADIUS,
      color: COLORS.lightBg
    }))
    const fresh = isFresh(shortcut, Date.now())
    const isOn = fresh && shortcut.ison === true
    const isOff = fresh && shortcut.ison === false
    const unknown = !isOn && !isOff
    const size = unknown ? UNKNOWN_ICON : CARD_ICON
    const ix = x + Math.round((ICON_SIZE - size) / 2)
    const iy = y + Math.round((ICON_SIZE - size) / 2) - (unknown ? UNKNOWN_RAISE : 0)
    passThrough(this.createTrackedWidget(widget.FILL_RECT, {
      x: ix + 1, y: iy + 1, w: size - 2, h: size - 2,
      color: isOn && shortcut.color !== undefined ? shortcut.color : COLORS.lightOff
    }))
    passThrough(this.createTrackedWidget(widget.IMG, {
      x: ix, y: iy, w: size, h: size,
      auto_scale: size !== ICON_IMAGE_SIZE,
      // A light: its model's icon; a group: its room / zone class's
      src: tileIcon(shortcut)
    }))
    if (isOn || isOff) {
      passThrough(this.createTrackedWidget(widget.STROKE_RECT, {
        ...box,
        radius: TILE_RADIUS,
        line_width: px(3),
        // Off: a mid grey (#444444 vanished on the #333333 tile), so off reads
        // apart from an unknown state (no ring)
        color: isOn ? COLORS.success : CARD_OFF_RING
      }))
    }
    if (unknown) {
      // The "?" in the circle's lower part, under the raised icon
      const qh = Math.round(ICON_SIZE * 22 / 80)
      passThrough(this.createTrackedWidget(widget.TEXT, {
        x, y: y + Math.round(ICON_SIZE * 65 / 80) - Math.round(qh / 2), w: ICON_SIZE, h: qh,
        text: '?',
        text_size: Math.round(ICON_SIZE * 18 / 80),
        color: COLORS.text,
        align_h: align.CENTER_H,
        align_v: align.CENTER_V
      }))
    }
    // On top, the tap: clear, a dark disc while pressed (tools/
    // gen-card-press.cjs), so the tile, icon and ring darken together
    this.createTrackedWidget(widget.BUTTON, {
      ...box,
      text: '',
      normal_src: 'card-tile-normal.png',
      press_src: 'card-tile-press.png',
      click_func: () => this.onShortcutClick(shortcut)
    })
  },

  truncateName(name, maxLen) {
    if (!name) return '---'
    if (name.length <= maxLen) return name
    return name.substring(0, maxLen - 1) + '…'
  },

  openApp() {
    logger.log('Widget: Opening app')
    push({ url: 'page/index' })
  },

  onShortcutClick(shortcut) {
    logger.log('Widget: Shortcut clicked:', shortcut.kind || 'light', shortcut.lightId ?? shortcut.groupId)
    push({
      url: 'page/quick-toggle',
      params: JSON.stringify(shortcut.kind === 'group'
        ? { kind: 'group', groupId: shortcut.groupId, name: shortcut.name }
        : { lightId: shortcut.lightId, lightName: shortcut.lightName })
    })
  },

  clearAllWidgets() {
    const widgets = cardWidgets
    cardWidgets = []
    widgets.forEach(w => {
      try { deleteWidget(w) } catch (e) {
        logger.error('Del widget err', e)
      }
    })
  },

  createTrackedWidget(type, props) {
    const w = createWidget(type, props)
    cardWidgets.push(w)
    return w
  },

  onDestroy() {
    logger.debug('Widget: onDestroy')
    this.clearAllWidgets()
    // Built again, the card draws in full
    drawnKey = ''
    cardProbe('onDestroy')
  }
})