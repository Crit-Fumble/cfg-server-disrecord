/** Whether a value has a Discord snowflake's shape. An id from a path or a file is untrusted input, so check it. */
export function isSnowflake(value: string): boolean {
  return /^\d{1,20}$/.test(value)
}
