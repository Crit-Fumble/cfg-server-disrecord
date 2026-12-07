/** A control token this short can be guessed; `openssl rand -hex 32` makes 64 characters. */
export const MIN_CONTROL_TOKEN_LENGTH = 32

/**
 * Refuse to serve the dashboard on a non-loopback bind without a
 * `CONTROL_TOKEN`.
 *
 * The self-host control server defaults to a `127.0.0.1` bind, and the "no
 * token ⇒ every request allowed" rule is only defensible because of that. A
 * dashboard inherits the same bind — so when the bind widens, the token has to
 * stop being optional. A boot-time refusal beats a line in the docs: the
 * failure it prevents is an open, unauthenticated recording surface on a public
 * interface, which is not something anyone should learn about from a doc they
 * did not read.
 *
 * Self-host takes `CONTROL_HOST`, which the image sets to 0.0.0.0, so in the
 * container this is what makes `CONTROL_TOKEN` required.
 */
export function assertOpenSurfaceBindIsSafe(
  host: string,
  controlToken: string | undefined,
  /**
   * What is about to be served, for the error message. Defaults to the
   * dashboard; the settings write API asks the identical question, so it
   * reuses this rather than restating the reasoning.
   */
  surface = 'self-host dashboard',
): void {
  const loopback = host === '127.0.0.1' || host === 'localhost' || host === '::1'
  if (loopback) return
  if (!controlToken) {
    throw new Error(
      `refusing to serve the ${surface} on ${host} without CONTROL_TOKEN — ` +
        'a non-loopback bind with no auth is an open recording surface. Set CONTROL_TOKEN, ' +
        'or set CONTROL_HOST=127.0.0.1 (a container needs the wide bind, so set the token).',
    )
  }
  if (controlToken.length < MIN_CONTROL_TOKEN_LENGTH) {
    throw new Error(
      `refusing to serve the ${surface} on ${host}: CONTROL_TOKEN is shorter than ${MIN_CONTROL_TOKEN_LENGTH} ` +
        'characters, short enough to guess. Make one with `openssl rand -hex 32`.',
    )
  }
}
