import path from 'node:path'

/** The repo's root, for a test that reads a file by its path: the same wherever the test sits. */
export const REPO_ROOT = path.resolve(__dirname, '../..')
