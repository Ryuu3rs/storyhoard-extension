import { beforeAll, describe, expect, it } from "vitest"
import { z } from "zod"
import { RUNTIME_REQUEST_TYPES, runtimeRequestSchemaFor } from "../runtime"
import { siteOf, webOf } from "../test-support/chapter-sites"
import { rowsOf, startWorker, type WholeWorker } from "../test-support/whole-worker"

// Whatever a page of the extension asks the background for, a title read past the newest chapter its site lists stays
// where it is. Every request type is sent, filled in from its own schema, so a new one is tried without being named
// here. features/library/shortcuts-never-lower-progress.test.ts looks at what the buttons ask for.

// These take the title or the whole library away, or put another one in its place.
const TAKES_AWAY = [
    "data:backup:restore",
    "data:import",
    "data:reset",
    "library:clear",
    "library:merge",
    "library:remove",
    "title:source-undo"
]

const site = siteOf("plain", "ahead")
const AHEAD = 45
const [, , [ending]] = site.before as [unknown, unknown, [string, number]]
type Json = {
    type?: string | string[]
    properties?: Record<string, Json>
    items?: Json
    anyOf?: Json[]
    enum?: unknown[]
    const?: unknown
    minimum?: number
    format?: string
}

function filled(schema: Json, name: string, values: Record<string, unknown>): unknown {
    if (schema.const !== undefined) return schema.const
    if (name in values && schema.type !== "array") return values[name]
    if (schema.anyOf) return filled(schema.anyOf[0]!, name, values)
    if (schema.enum) return schema.enum[0]
    if (schema.properties)
        return Object.fromEntries(
            Object.entries(schema.properties).map(([key, property]) => [key, filled(property, key, values)])
        )
    if (schema.type === "array") return schema.items ? [filled(schema.items, name.replace(/s$/, ""), values)] : []
    if (schema.type === "boolean") return true
    if (schema.type === "number" || schema.type === "integer") return Math.max(1, schema.minimum ?? 1)
    if (schema.format === "uri") return values["url"]
    return schema.type === "string" ? "a".repeat(22) : undefined
}

describe("a title read past the newest chapter of its site", () => {
    let worker: WholeWorker
    let values: Record<string, unknown>
    const title = async () =>
        rowsOf<{ id: string; lastReadChapterNumber?: number; progressResetAt?: number }>(
            await worker.save(),
            "manga"
        ).find(({ id }) => id === values["mangaId"])

    beforeAll(async () => {
        worker = await startWorker(() => import("../../entrypoints/background"), {
            page: webOf([site], () => site.before)
        })
        const url = site.at(ending)
        await worker.visit(url)
        await worker.add(url)
        await worker.check()
        const [{ id }] = rowsOf<{ id: string }>(await worker.save(), "manga") as [{ id: string }]
        const [chapter] = rowsOf<{ id: string; sortKey: number }>(await worker.save(), "chapters").filter(
            row => row.sortKey === 12
        )
        await worker.ask({ type: "library:numbers", mangaId: id, lastReadChapterNumber: AHEAD })
        values = {
            mangaId: id,
            canonicalId: id,
            chapterId: chapter!.id,
            sourceId: site.host,
            sourceMangaId: site.name,
            mangaUrl: site.seriesUrl,
            url,
            chapterUrl: url,
            representativeChapterUrl: url,
            title: site.title,
            // Reading, not a number typed in the drawer: that one may lower it.
            lastReadChapterNumber: 12,
            latestChapterNumber: 12,
            latestChapter: "12",
            lastReadChapterId: chapter!.id,
            username: "reader",
            language: "en",
            updateIntervalMinutes: 60
        }
    }, 60_000)

    it("starts out there", async () => {
        expect(await title()).toMatchObject({ lastReadChapterNumber: AHEAD })
    })

    it.each(RUNTIME_REQUEST_TYPES.filter(type => !TAKES_AWAY.includes(type)))("stays there after %s", async type => {
        const schema = runtimeRequestSchemaFor(type)
        const request = filled(z.toJSONSchema(schema, { unrepresentable: "any" }) as Json, "", values)
        expect(schema.safeParse(request).error?.issues).toBeUndefined()
        // It may refuse, as nothing but this one site answers; it may not lower the number.
        await worker.ask(request as { type: string }).catch(() => undefined)
        const { lastReadChapterNumber, progressResetAt } = (await title())!
        expect([lastReadChapterNumber, progressResetAt]).toEqual([AHEAD, undefined])
    })
})
