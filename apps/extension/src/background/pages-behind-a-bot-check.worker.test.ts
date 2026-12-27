import { afterEach, describe, expect, it, vi } from "vitest"
import {
    addedFrom,
    HOUR,
    latestOf,
    range,
    siteOf,
    tierOf,
    withTitlesLike,
    type Shelf,
    type Shown,
    type Title
} from "../test-support/script-lists"
import { rowsOf, startWorker, type WebPage } from "../test-support/whole-worker"

// The real background on a site that answers every request of the extension with a bot check and shows its lists only in
// a page the browser opens. Every title has ten chapters and gets the eleventh in the test.

const ENTRY = () => import("../../entrypoints/background")
const SITE = "reader.example"
const ONLY_OPENED: Shown = { out: 10, linked: 0, rest: "page" }

// What an opened page is at each look at it: the bot check, gone because it just passed (an error in Chromium, nothing in
// Firefox), without its list yet, with an address on it that still holds the token of the check, or as it should be.
type Look = "check" | "leaves" | "blank" | "bare" | "token" | "list"
const BOT_CHECK: WebPage = { title: "Just a moment...", links: [], status: 403 }
const TOKEN = '<a href="https://share.example/?u=https://reader.example/manga/x?__cf_chl_tk=a1b2">Share</a>'

afterEach(() => vi.restoreAllMocks())

// `looksAt` names what an opened page of a title is, look by look. The last one stays.
async function guarded(count: number, looksAt: (name: string) => Look[]) {
    const all = range(1, count).map(i => `lantern-${i}x`)
    const shelf: Shelf = Object.fromEntries(all.map(name => [name, { ...ONLY_OPENED }]))
    const { web, asked, site } = siteOf(shelf)
    let worker = await startWorker(ENTRY, web)
    await addedFrom(worker, all[0]!, 10)
    await worker.check()
    const device = withTitlesLike(await worker.save(), all[0]!, all.slice(1))
    expect(tierOf(device)).toBe("tab")
    device.storage["tabListRenderedAt"] = Object.fromEntries(
        rowsOf<Title>(device, "manga").map(title => [`${title.sourceId}:${title.sourceMangaId}`, device.at - 4 * HOUR])
    )
    for (const shown of Object.values(shelf)) shown.out = 11
    site.isGuarded = true
    const { rendered } = web
    const looked = new Map<string, number>()
    web.rendered = url => {
        const name = url.split("/").at(-1)!
        const looks = looksAt(name)
        const at = looked.get(url) ?? 0
        looked.set(url, at + 1)
        const look = looks[Math.min(at, looks.length - 1)]
        if (look === "check") return BOT_CHECK
        if (look === "leaves") throw new Error("Frame with ID 0 was removed.")
        if (look === "blank") return undefined
        if (look === "bare") return { title: name, links: [] }
        site.isGuarded = false
        const shown = rendered!(url)!
        site.isGuarded = true
        return look === "token" ? { ...shown, script: TOKEN } : shown
    }
    worker = await startWorker(ENTRY, web, device)
    const upToDate = async () => {
        const latest = latestOf(await worker.save())
        return all.filter(name => latest[name] === 11).length
    }
    const next = () => looked.clear()
    return { worker, asked, upToDate, next }
}

describe("a site whose bot check stands before every request and passes by itself in an opened page", () => {
    it.each<[string, Look[]]>([
        ["is there at once", ["list"]],
        ["passes between two looks", ["check", "check", "list"]],
        ["passes while the page is looked at", ["check", "leaves", "list"]],
        ["passes at the first look", ["leaves", "list"]],
        ["passes while the page is looked at, in Firefox", ["check", "blank", "list"]],
        ["leaves its token in an address on the page", ["check", "token"]],
        ["comes before a list that a script builds later", ["check", "bare", "bare", "list"]],
        ["is gone, and a script builds the list later", ["bare", "bare", "list"]]
    ])(
        "reads all its titles in one check when it %s",
        async (_, looks) => {
            const { worker, upToDate } = await guarded(12, () => looks)
            const { status, told } = await worker.check()
            expect(await upToDate()).toBe(12)
            expect(worker.openedPages).toHaveLength(12)
            expect(worker.stillOpen()).toBe(0)
            expect(status).toMatchObject({ checked: 12, needsVerify: [], failed: 0 })
            expect(told).toBe(12)
        },
        120_000
    )
})

describe("a site whose bot check stands before every request and never passes by itself", () => {
    it("gets one page opened and is the reader's to open", async () => {
        const { worker, upToDate } = await guarded(12, () => ["check"])
        const { status } = await worker.check()
        expect([await upToDate(), worker.openedPages.length]).toEqual([0, 1])
        expect(status).toMatchObject({ needsVerify: [{ count: 12 }] })
    }, 60_000)
})

describe("titles of such a site whose opened page shows no list", () => {
    const broken = "lantern-1x"

    it.each<[string, Look[]]>([
        ["has no list", ["bare"]],
        ["never loads", ["leaves"]]
    ])(
        "hold back no other title when the page of one %s",
        async (_, looks) => {
            const { worker, upToDate, next } = await guarded(12, name => (name === broken ? looks : ["list"]))
            const { status } = await worker.check()
            expect(await upToDate()).toBe(11)
            const { needsVerify = [] } = status as { needsVerify?: { count: number }[] }
            expect(needsVerify.map(({ count }) => count)).toEqual(looks[0] === "leaves" ? [1] : [])
            next()
            await worker.check()
            expect(await upToDate()).toBe(11)
        },
        120_000
    )

    it.each<[string, Look]>([
        ["has a list", "bare"],
        ["loads", "leaves"]
    ])(
        "get two pages in a check when none of them %s",
        async (_, look) => {
            const { worker, upToDate, next } = await guarded(12, () => [look])
            const opened: number[] = []
            for (let check = 0; check < 8; check++) {
                const before = worker.openedPages.length
                next()
                await worker.check(6 * 60, [SITE])
                opened.push(worker.openedPages.length - before)
            }
            expect(await upToDate()).toBe(0)
            expect(Math.max(...opened)).toBe(2)
        },
        120_000
    )
})
