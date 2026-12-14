import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { beforeEach, describe, expect, it, vi } from "vitest"

vi.stubGlobal("browser", fakeBrowser)

const { db } = await import("../db/database")
const { readCoverLookups, updateCoverLookups } = await import("./covers")
const { deleteArchProfile, putArchProfile, replaceArchProfileRecipe, storeDerivedSeedList, storeReprobedSiteProfile } =
    await import("./sources")

const answered = async () => Object.keys((await readCoverLookups()).answers)

beforeEach(async () => {
    fakeBrowser.reset()
    await db.archProfiles.clear()
    await db.archProfiles.put({ id: "reader", profile: {}, importedAt: 1, origin: "user" })
    await updateCoverLookups(({ answers, sources }) => {
        answers["reader:a"] = { at: Date.now(), failed: true }
        answers["reader-two:a"] = { at: Date.now() }
        sources["reader"] = { failures: 0, pausedUntil: Date.now() + 1000 }
    })
})

describe("what a site answered about covers", () => {
    it.each<[string, () => Promise<unknown>]>([
        ["added", () => putArchProfile("reader", {})],
        ["given a chapter list", () => storeDerivedSeedList("reader", {}, () => true)],
        ["read again", () => storeReprobedSiteProfile("reader", {}, () => true)],
        ["repaired", () => replaceArchProfileRecipe("reader", row => row)],
        ["removed", () => deleteArchProfile("reader")]
    ])("is forgotten when the site is %s", async (_name, change) => {
        await change()
        expect(await answered()).toEqual(["reader-two:a"])
        expect((await readCoverLookups()).sources).toEqual({})
    })

    it("stays when a change is refused", async () => {
        expect(await storeReprobedSiteProfile("reader", {}, () => false)).toBe(false)
        expect(await answered()).toHaveLength(2)
    })
})
