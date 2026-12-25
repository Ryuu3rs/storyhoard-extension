import "fake-indexeddb/auto"
import { existsSync } from "node:fs"
import { createRequire } from "node:module"
import Dexie from "dexie"
import { describe, expect, it } from "vitest"
import config from "../../wxt.config"
import { MODERN_DEXIE } from "./modern-dexie"

type ViteOf = (env: { mode: string }) => { resolve: { alias: (typeof MODERN_DEXIE)[] } }

describe("the database library", () => {
    it("is the file without the code for old browsers, in a build and in these tests", () => {
        const { alias } = (config.vite as unknown as ViteOf)({ mode: "production" }).resolve
        const used = alias.find(({ find }) => find.test("dexie"))?.replacement
        expect(used).toBe(MODERN_DEXIE.replacement)
        expect(existsSync(createRequire(import.meta.url).resolve(used!))).toBe(true)
        expect(String(Dexie)).toMatch(/^class\b/)
    })
})
