// The database library comes as two files that do the same: one for browsers without classes and async functions,
// which `dexie` gives a build, and this one, about 7.5 KiB smaller. The builds (wxt.config.ts) and the tests
// (vitest.config.ts) use the same file, so what the tests see is what ships.
export const MODERN_DEXIE = { find: /^dexie$/, replacement: "dexie/dist/modern/dexie.min.mjs" }
