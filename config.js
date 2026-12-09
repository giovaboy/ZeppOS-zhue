// Build switches for the whole app: watch, side service, settings page.
// The Logs box is the zeppos-logs package (github.com/giovaboy/zeppos-logs,
// its README); shared rule: ../_shared/zeppos-ai-doc/logging.md
import { createLogConfig } from 'zeppos-logs/config'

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
export const LOG_LEVEL = 'off'

// Lines to the PC: the settings page's Logs card takes the PC's address, and
// the side service sends every line of the Logs box there too
// (~/projects/coronas-scripts/log-sink.py writes them to
// ../_shared/device-logs/zhue-<watch>.log); with it, Detailed logs (trace
// without a rebuild) and Mark. Never in a build for the store: false there,
// and LOG_LEVEL 'off' turns it off too
const PC = false
export const LOG_TO_PC = PC && LOG_LEVEL !== 'off'

// The log configuration, given to every part of zeppos-logs (config: LOGS):
// Zeus bundles each part on its own and drops a module none of whose exports
// it uses, so a setting made by a call here would not reach them all
export const LOGS = createLogConfig({ level: LOG_LEVEL, dev: DEV, toPc: LOG_TO_PC })

// logs(level): lines of that level are logged now (Detailed logs included);
// buildLogs(level): by the build itself; logsPrivate(): the bridge's address
// and the phone's console, only in developer builds with trace. The bridge
// key: never, in any build (app-side/log.js scrubLog)
export const { logs, buildLogs, logsPrivate } = LOGS
