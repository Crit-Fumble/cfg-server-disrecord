/**
 * Pino structured logger. Per-module children via .child(name).
 *
 * Writes to stdout always, and additionally to a file on the mounted output
 * volume when one can be opened — worker containers are AutoRemove, so stdout
 * alone does not survive the container (see file-destination.ts).
 */
import pino from 'pino'
import { openLogFileDestination } from '@/clients/logger/file-destination.js'
import { scrubbedErrSerializer } from '@/clients/logger/scrub.js'
import { loggerConfig } from '@/config/logging.js'

const { level, mode } = loggerConfig()

const fileDestination = openLogFileDestination()

// Every stream must carry an explicit level: pino's multistream defaults an
// unspecified per-stream level to 'info', which would silently swallow
// LOG_LEVEL=debug — the setting an operator reaches for while diagnosing.
const destination = fileDestination
  ? pino.multistream([
      { level, stream: process.stdout },
      { level, stream: fileDestination.stream },
    ])
  : process.stdout

export const logger = pino({ level, base: { mode, pid: process.pid }, serializers: { err: scrubbedErrSerializer } }, destination)

if (fileDestination) {
  logger.info({ path: fileDestination.path }, 'worker log file open')
}

export type Logger = typeof logger
