import { isSnowflake } from '@/utils/snowflake.js'

it.each(['1', '123456789012345678', '12345678901234567890'])('takes %s', (value) => {
  expect(isSnowflake(value)).toBe(true)
})

it.each(['', '123456789012345678901', '12a', ' 123', '../1'])('refuses %j', (value) => {
  expect(isSnowflake(value)).toBe(false)
})
