import { speakerAvatar, speakerName } from '@/services/recording/session-runner/speakers.js'

it('names a speaker by their guild member, then their user, then their id, all through rest', async () => {
  const memberDisplayName = jest.fn(async () => 'Sir Mumbles')
  const readUser = jest.fn(async () => ({ displayName: 'Mumbley', avatarUrl: 'https://cdn.example/a.png' }))
  const rest = { memberDisplayName, readUser } as never
  expect(await speakerName(rest, 'guild-1', 'u-1')).toBe('Sir Mumbles')
  expect(memberDisplayName).toHaveBeenCalledWith('guild-1', 'u-1')

  memberDisplayName.mockRejectedValueOnce(new Error('left the guild'))
  expect(await speakerName(rest, 'guild-1', 'u-1')).toBe('Mumbley')
  expect(readUser).toHaveBeenCalledWith('u-1')

  memberDisplayName.mockResolvedValueOnce(null as never)
  expect(await speakerName(rest, 'guild-1', 'u-1')).toBe('Mumbley')

  memberDisplayName.mockRejectedValueOnce(new Error('left the guild'))
  readUser.mockRejectedValueOnce(new Error('relay down'))
  expect(await speakerName(rest, 'guild-1', 'u-1')).toBe('u-1')
})

it("takes a speaker's webhook avatar from rest, and none when rest cannot read them", async () => {
  const readUser = jest.fn(async () => ({ displayName: 'Mumbley', avatarUrl: 'https://cdn.example/a.png' }))
  const rest = { readUser } as never
  expect(await speakerAvatar(rest, 'u-1')).toBe('https://cdn.example/a.png')
  readUser.mockRejectedValueOnce(new Error('relay down'))
  expect(await speakerAvatar(rest, 'u-1')).toBeNull()
})
