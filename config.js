// Build switches for the whole app: watch, side service, settings page.
// Shared rule for every ZeppOS project: ../_shared/zeppos-ai-doc/logging.md

// Developer build: the Logs box may show the bridge's address and the phone's
// console gets the side service's lines. The bridge key is scrubbed in every
// build. Never in a build given to others
export const DEV = false

// How much goes to the phone's Logs box (settings page):
//   'trace' everything, the diagnostic lines too (devLog / vlog): test builds
//   'info'  the main events (a tap and its outcome) and the problems: builds
//           given to someone helping with a problem
//   'warn'  only the problems
//   'off'   PUBLIC RELEASES: nothing is logged, no line goes to the phone, and
//           the settings page has no Logs box. A user with a problem reports
//           it; one willing to help gets a test build with the logs on
export const LOG_LEVEL = 'trace'

const LEVELS = { trace: 0, info: 1, warn: 2, off: 3 }

// Lines of `level` are logged in this build (none with 'off', warn included)
export const logs = (level) => LEVELS[level] >= LEVELS[LOG_LEVEL]

// The Logs box and the watch → phone lines exist in this build
export const logsEnabled = () => LOG_LEVEL !== 'off'

// Lines to the PC (shared rule, logging.md "Lines to the PC"): the settings
// page's Logs card takes the PC's address, and the side service sends every
// line of the Logs box there too (../_shared/tools/log-sink.py writes them to
// ../_shared/device-logs/zhue-<watch>.log). Only with the Logs box on (not
// with 'off'). Never in a build for the store: false there
export const LOG_TO_PC = true
export const logsToPc = () => LOG_TO_PC && logsEnabled()

// TEMPORARY (memory test, 2026-12-04): the whole of getPerformance('memory')
// at the app's start and close, the first pages shown and closed, the exit
// from the groups page, and in the shortcut card (module loaded, build,
// onResume, onPause, onDestroy, with their times in ms). Trace lines; the
// card's wait in a file until the app's next probe (utils/memory.js
// createMemoryProbe). Off, then removed, once the test is over
export const MEMORY_PROBE = true

// The bridge's address in the Logs box, and the phone's console: developer
// builds with trace only. The bridge key (hue_username): never, in any build
// (see app-side/log.js scrubLog)
export const logsPrivate = () => DEV && logs('trace')
