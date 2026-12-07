import { assertOpenSurfaceBindIsSafe } from '@/config/open-surface-bind.js'

describe('assertOpenSurfaceBindIsSafe', () => {
  it('allows a loopback bind with no token — the existing self-host contract', () => {
    expect(() => assertOpenSurfaceBindIsSafe('127.0.0.1', undefined)).not.toThrow()
    expect(() => assertOpenSurfaceBindIsSafe('::1', undefined)).not.toThrow()
    expect(() => assertOpenSurfaceBindIsSafe('localhost', undefined)).not.toThrow()
  })

  it('allows a wide bind when a control token of at least 32 characters is set', () => {
    expect(() => assertOpenSurfaceBindIsSafe('0.0.0.0', 'a'.repeat(32))).not.toThrow()
  })

  it('refuses a wide bind whose control token is short enough to guess', () => {
    expect(() => assertOpenSurfaceBindIsSafe('0.0.0.0', 'secret')).toThrow(/shorter than 32/)
    expect(() => assertOpenSurfaceBindIsSafe('0.0.0.0', 'a'.repeat(31))).toThrow(/openssl rand -hex 32/)
  })

  it('leaves a loopback bind alone whatever the token length', () => {
    expect(() => assertOpenSurfaceBindIsSafe('127.0.0.1', 'short')).not.toThrow()
  })

  it('refuses a wide bind with no token', () => {
    // "no CONTROL_TOKEN ⇒ every request allowed" is only defensible on
    // loopback. Widening the bind without a token would put an open recording
    // surface on a public interface — a boot-time refusal, not a doc line.
    expect(() => assertOpenSurfaceBindIsSafe('0.0.0.0', undefined)).toThrow(/CONTROL_TOKEN/)
    expect(() => assertOpenSurfaceBindIsSafe('10.0.0.5', '')).toThrow(/open recording surface/)
  })
})
