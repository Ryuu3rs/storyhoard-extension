import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { flushSync } from "svelte"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { UNLISTED_SOURCE_LABEL, type SourceLabelInfo } from "../../core/source-labels"

const sendRuntimeMessage = vi.hoisted(() => vi.fn())
vi.mock("../../runtime", () => ({ sendRuntimeMessage }))

async function freshStore() {
    vi.resetModules()
    return (await import("./sources.svelte")).sources
}

const info = (id: string, position: number, patch: Partial<SourceLabelInfo> = {}): SourceLabelInfo => ({
    id,
    position,
    label: `Source ${position}`,
    official: false,
    used: true,
    domains: [],
    registered: true,
    ...patch
})

beforeEach(() => {
    sendRuntimeMessage.mockReset()
})

describe("sources store", () => {
    it("names a source by the user's label and never by its id", async () => {
        const store = await freshStore()
        expect(store.name("site.a")).toBe(UNLISTED_SOURCE_LABEL)

        sendRuntimeMessage.mockResolvedValue([info("site.a", 1), info("site.b", 2, { label: "My shelf" })])
        await store.loadLabels()

        expect(sendRuntimeMessage).toHaveBeenCalledWith({ type: "source:labels" })
        expect(store.name("site.a")).toBe("Source 1")
        expect(store.name("site.b")).toBe("My shelf")
        expect(store.name("site.unknown")).toBe(UNLISTED_SOURCE_LABEL)
    })

    it("keeps the last labels and list when a load fails", async () => {
        const store = await freshStore()
        store.infos = [info("site.a", 1)]
        store.list = [
            {
                id: "site.a",
                label: "Source 1",
                position: 1,
                official: false,
                domains: [],
                capabilities: [],
                canSearch: true
            }
        ]
        sendRuntimeMessage.mockRejectedValue(new Error("no background"))

        await store.loadLabels()
        await store.loadList()

        expect(store.name("site.a")).toBe("Source 1")
        expect(store.list).toHaveLength(1)
    })

    it("empties the added sites when they cannot be read", async () => {
        const store = await freshStore()
        sendRuntimeMessage.mockResolvedValueOnce([{ id: "user.x", name: "x", domains: ["x.test"] }])
        await store.loadAdded()
        expect(sendRuntimeMessage).toHaveBeenCalledWith({ type: "source:list" })
        expect(store.added).toHaveLength(1)

        sendRuntimeMessage.mockRejectedValueOnce(new Error("offline"))
        await store.loadAdded()
        expect(store.added).toEqual([])
    })

    it("orders only the sources the user has used, and reloads the list on request", async () => {
        const store = await freshStore()
        store.infos = [info("site.a", 1), info("site.b", 2, { used: false }), info("site.c", 3)]
        expect(store.ordered.map(i => i.id)).toEqual(["site.a", "site.c"])

        sendRuntimeMessage.mockResolvedValue([
            {
                id: "site.a",
                label: "Source 1",
                position: 1,
                official: false,
                domains: [],
                capabilities: ["pages"],
                canSearch: false
            }
        ])
        await store.loadList()
        expect(sendRuntimeMessage).toHaveBeenCalledWith({ type: "sources:list" })
        expect(store.list[0]?.capabilities).toEqual(["pages"])
    })

    it("updates every reader of a name when the labels change", async () => {
        const store = await freshStore()
        store.infos = [info("site.a", 1)]
        const seen: string[] = []
        const stop = $effect.root(() => {
            $effect(() => {
                seen.push(store.name("site.a"))
            })
        })
        flushSync()
        store.infos = [info("site.a", 1, { label: "Renamed" })]
        flushSync()
        stop()
        expect(seen).toEqual(["Source 1", "Renamed"])
    })

    it("is the only place the pages ask for source labels or the source list", () => {
        const entrypoints = fileURLToPath(new URL("../../../entrypoints", import.meta.url))
        const pages = readdirSync(entrypoints, { recursive: true, encoding: "utf8" }).filter(path =>
            path.endsWith(".svelte")
        )
        expect(pages.length).toBeGreaterThan(5)
        for (const page of pages) {
            const text = readFileSync(join(entrypoints, page), "utf8")
            expect(text, page).not.toContain('type: "source:labels"')
            expect(text, page).not.toContain('type: "sources:list"')
        }
    })
})
