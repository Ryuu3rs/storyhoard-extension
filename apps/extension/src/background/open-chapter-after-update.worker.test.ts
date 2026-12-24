import { describe, expect, it } from "vitest"
import { siteOf, webOf } from "../test-support/chapter-sites"
import { rowsOf, startWorker, type SavedDevice } from "../test-support/whole-worker"

// A chapter is open in a tab while an update goes in. Its panel is dead from then on. The new version puts a working one
// there, but the reader did nothing, so nothing may change in the library or the history: a panel for a site that was
// only recognised records its page as read when it goes up, and that brought a removed title back.

const load = () => import("../../entrypoints/background")
// Every update looks for missing genres and covers, and notes on the title when it did.
const kept = (device: SavedDevice) => ({
    titles: rowsOf<{ id: string }>(device, "manga").map(title => ({ ...title, metadataUpdatedAt: undefined })),
    history: rowsOf(device, "historyEvents"),
    chapters: rowsOf(device, "chapters")
})

describe.each([
    ["an added site", "added"],
    ["a site that was only recognised", "recognised"]
] as const)("a chapter of %s that stays open over an update", { timeout: 60_000 }, (_name, state) => {
    it.each([
        ["kept", false],
        ["removed", true]
    ] as const)("leaves its %s title as it is", async (name, removed) => {
        const site = siteOf("plain", `${state}-${name}`)
        const pages = webOf([site], () => site.before)
        const web = {
            page: (url: string) => {
                const page = pages(url)
                return page && { ...page, reader: true }
            }
        }
        const [open, further] = [site.at(site.before[0]![0]), site.at(site.before[2]![0])]
        const old = await startWorker(load, web)
        if (state === "added") {
            await old.visit(open)
            await old.add(open)
        }
        const detected = state === "recognised"
        expect((await old.visit(open))?.detected).toBe(detected)
        await old.visit(further)
        const [title] = kept(await old.save()).titles
        if (removed) await old.ask({ type: "library:remove", mangaId: title!.id })
        const device = await old.save()
        expect(kept(device).titles).toHaveLength(removed ? 0 : 1)

        const worker = await startWorker(load, web, device)
        const panel = await worker.updated({ url: open, detected })
        expect(panel).toEqual(detected ? undefined : { url: open, detected: false })
        expect(kept(await worker.save())).toEqual(kept(device))
    })
})
