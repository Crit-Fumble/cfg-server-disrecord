/**
 * The logger's settings. The logger is built when its module loads, before serve mode resolves its config, so these
 * read the environment themselves, at call time.
 */
import { DEFAULT_OUTPUT_DIR } from '@/config/standalone.js'

/** Default ceiling per worker boot. Far above a healthy session (~20 KB). */
const DEFAULT_LOG_FILE_MAX_BYTES = 32 * 1024 * 1024

/** The log level, and the mode hint every line carries. */
export function loggerConfig(): { level: string; mode: string } {
  return {
    level: process.env.LOG_LEVEL ?? 'info',
    mode: (process.env.DISRECORD_MODE_HINT ?? '?').slice(0, 16),
  }
}

export interface LogFileConfig {
  /** Where the worker's output volume is mounted; the log folder sits inside it. */
  outputDir: string
  installationId: string
  maxBytes: number
}

/** Where the worker's log file goes, or null when file logging is off (`DISRECORD_LOG_TO_FILE=0`). */
export function logFileConfig(): LogFileConfig | null {
  if (process.env.DISRECORD_LOG_TO_FILE === '0') return null
  return {
    outputDir: process.env.OUTPUT_DIR ?? DEFAULT_OUTPUT_DIR,
    installationId: process.env.DISRECORD_INSTALLATION_ID ?? 'standalone',
    maxBytes: Number(process.env.DISRECORD_LOG_FILE_MAX_BYTES ?? DEFAULT_LOG_FILE_MAX_BYTES),
  }
}
