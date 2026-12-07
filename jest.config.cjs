/** @type {import('jest').Config} */
module.exports = {
  testEnvironment: 'node',
  testMatch: [
    '<rootDir>/src/**/*.test.ts',
    '<rootDir>/tests/unit/**/*.test.ts',
    '<rootDir>/tests/integration/**/*.test.ts',
  ],
  moduleNameMapper: {
    // A module by its alias, with or without the .js the build emits.
    '^@/(.*)\\.js$': '<rootDir>/src/$1',
    '^@/(.*)$': '<rootDir>/src/$1',
    // Test helpers by their place under tests/, so a test that moves beside its source keeps its imports.
    '^@tests/(.*)\\.js$': '<rootDir>/tests/$1',
    '^@tests/(.*)$': '<rootDir>/tests/$1',
    // The native opus binding isn't rebuilt in CI; route every import to a
    // JS mock so unit tests that transitively pull in the voice stack run
    // without native bindings. Tests that need richer behavior still call
    // jest.mock('@discordjs/opus') themselves, which overrides this.
    '^@discordjs/opus$': '<rootDir>/__mocks__/@discordjs/opus.js',
    '^(\\.\\.?/.*)\\.js$': '$1',
  },
  transform: {
    '^.+\\.ts$': ['@swc/jest', {
      jsc: {
        parser: { syntax: 'typescript' },
        target: 'es2022',
      },
    }],
    // `jose` ships as ESM-only `.js`; transform it (ecmascript parser) so the
    // control-API JWT decode path (plugins/control-auth.ts) loads under jest.
    '^.+\\.js$': ['@swc/jest', {
      jsc: {
        parser: { syntax: 'ecmascript' },
        target: 'es2022',
      },
    }],
  },
  transformIgnorePatterns: ['/node_modules/(?!jose/)'],
  testPathIgnorePatterns: ['/node_modules/', '/dist/'],
  clearMocks: true,
}
