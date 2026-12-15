import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { beforeEach, describe, expect, it, vi } from "vitest"

vi.stubGlobal("browser", fakeBrowser)

vi.mock("@amr/sources", async importOriginal => ({
    ...(await importOriginal<typeof import("@amr/sources")>()),
    sourceRegistry: {
        get: vi.fn((id: string) => (id === "webtoons" ? { manifest: { languages: ["en"] } } : undefined))
    }
}))

const { db } = await import("../../core/db/database")
const { exportDatabase, importDatabase } = await import("../../core/repositories/backups")
const { listAllVersions } = await import("../../core/repositories/versions")
const { putWorkOverride, listWorkOverrides } = await import("../../core/repositories/sources")
const { ensureOwnSourceVersions, versionIdFor, ownSourceVersion, recordMirrorVersions } =
    await import("./work-versions")
const { OFFICIAL_SITES_DEFAULT } = await import("../sources/official-sources")
import type { LibraryManga } from "../../core/db/database"

function row(over: Partial<LibraryManga> = {}): LibraryManga {
    return {
        id: "webtoons:manga:tower",
        sourceId: "webtoons",
        sourceUrl: "https://www.webtoons.com/en/fantasy/tower-of-god/list?title_no=95",
        sourceMangaId: "95",
        title: "Tower of God",
        normalizedTitle: "tower of god",
        authors: [],
        status: "ongoing",
        addedAt: 1,
        updatedAt: 1,
        latestChapterNumber: 600,
        ...over
    }
}

// The library as library:list reads it: stored, then handed over whole.
async function syncLibrary(rows: LibraryManga[]): Promise<void> {
    await db.manga.bulkPut(rows)
    await ensureOwnSourceVersions(rows)
}

beforeEach(async () => {
    await fakeBrowser.storage.local.clear()
    await db.versions.clear()
    await db.workOverrides.clear()
    await db.manga.clear()
})

describe("ownSourceVersion", () => {
    it("builds a version from a library row, flagging official by real host", () => {
        const v = ownSourceVersion(row(), [{ domain: "webtoons.com", verified: true }], 123)
        expect(v).toMatchObject({
            id: "webtoons:95",
            sourceId: "webtoons",
            sourceMangaId: "95",
            languages: ["en"],
            latestChapterNumber: 600,
            isOfficialAtObservation: true,
            health: "unknown",
            numberingKind: "chapter",
            observedVia: "own-source"
        })
        expect(v.workKey).toBe("title:tower of god")
    })

    it("marks numberingKind unreliable when the row is flagged", () => {
        const v = ownSourceVersion(row({ chapterNumberingUnreliable: true }), [], 1)
        expect(v.numberingKind).toBe("unreliable")
        expect(v.isOfficialAtObservation).toBe(false)
    })

    it("omits a non-finite latest chapter number", () => {
        const v = ownSourceVersion(row({ latestChapterNumber: Infinity }), [], 1)
        expect(v.latestChapterNumber).toBeUndefined()
    })

    it("does not flag a listed site that is not verified as official", () => {
        const v = ownSourceVersion(row(), [{ domain: "webtoons.com", verified: false }], 1)
        expect(v.isOfficialAtObservation).toBe(false)
    })
})

describe("ensureOwnSourceVersions and a site whose officialness changed", () => {
    const overlayOnly = OFFICIAL_SITES_DEFAULT.find(site => site.verified !== true)!.domain
    const verified = OFFICIAL_SITES_DEFAULT.find(site => site.verified === true)!.domain

    function mirrorOn(domain: string, official: boolean) {
        const m = row({
            id: `other:manga:${domain}`,
            sourceId: "other",
            sourceMangaId: domain,
            sourceUrl: `https://${domain}/title/${domain}`
        })
        return {
            ...ownSourceVersion(m, [{ domain, verified: official }], 1),
            workKey: "title:tower of god",
            observedVia: "mirror-check" as const
        }
    }

    it("corrects another source's row recorded as official on a site that no longer is, and the reverse", async () => {
        await db.versions.bulkPut([mirrorOn(overlayOnly, true), mirrorOn(verified, false)])

        await syncLibrary([row()])

        expect((await db.versions.get(`other:${overlayOnly}`))?.isOfficialAtObservation).toBe(false)
        expect((await db.versions.get(`other:${verified}`))?.isOfficialAtObservation).toBe(true)
        expect((await db.versions.get(`other:${overlayOnly}`))?.observedVia).toBe("mirror-check")
    })

    it("leaves rows that are already right untouched", async () => {
        await db.versions.bulkPut([mirrorOn(overlayOnly, false), mirrorOn(verified, true)])
        await syncLibrary([row()])
        const before = await listAllVersions()

        await ensureOwnSourceVersions([row()])

        expect(await listAllVersions()).toEqual(before)
    })

    it("corrects them even with an empty library", async () => {
        await db.versions.put(mirrorOn(overlayOnly, true))

        await ensureOwnSourceVersions([])

        expect((await db.versions.get(`other:${overlayOnly}`))?.isOfficialAtObservation).toBe(false)
    })
})

describe("ensureOwnSourceVersions", () => {
    it("creates exactly one own-source version per row and is idempotent", async () => {
        const rows = [row(), row({ id: "webtoons:manga:sss", sourceMangaId: "222", title: "Solo" })]
        await syncLibrary(rows)
        let all = await listAllVersions()
        expect(all.map(v => v.id).sort()).toEqual(["webtoons:222", "webtoons:95"])

        // second call writes nothing new
        await syncLibrary(rows)
        all = await listAllVersions()
        expect(all).toHaveLength(2)
    })

    it("writes nothing for an empty library", async () => {
        await ensureOwnSourceVersions([])
        expect(await listAllVersions()).toHaveLength(0)
    })

    it("refreshes an own-source row when the title advances (no stale pool)", async () => {
        await syncLibrary([row({ latestChapterNumber: 100 })])
        expect((await listAllVersions())[0]?.latestChapterNumber).toBe(100)
        // same id, advanced chapter -> the pool row updates rather than staying at 100
        await syncLibrary([row({ latestChapterNumber: 300 })])
        const all = await listAllVersions()
        expect(all).toHaveLength(1)
        expect(all[0]?.latestChapterNumber).toBe(300)
    })
})

describe("ensureOwnSourceVersions with titles that left the library", () => {
    const other = (over: Partial<LibraryManga>) =>
        row({ sourceId: "site-a", sourceUrl: "https://site-a.example/x", title: "X", ...over })

    it("drops the own-source row of a title no longer in the library", async () => {
        const kept = other({ id: "site-a:manga:kept", sourceMangaId: "kept" })
        const gone = other({ id: "site-a:manga:gone", sourceMangaId: "gone" })
        await syncLibrary([kept, gone])

        await db.manga.delete(gone.id)
        await ensureOwnSourceVersions([kept])

        expect((await listAllVersions()).map(v => v.id)).toEqual(["site-a:kept"])
    })

    it("drops every own-source row once the library is empty, and keeps mirror rows", async () => {
        const title = other({ id: "site-a:manga:t", sourceMangaId: "t" })
        await db.manga.put(title)
        await ensureOwnSourceVersions([title])
        await recordMirrorVersions(title.id, [
            { sourceId: "site-b", sourceMangaId: "t", url: "https://site-b.example/t" }
        ])
        await db.manga.clear()

        await ensureOwnSourceVersions([])

        expect((await listAllVersions()).map(v => [v.id, v.observedVia])).toEqual([["site-b:t", "mirror-check"]])
    })
})

describe("ensureOwnSourceVersions and a title's other sources", () => {
    const onA = row({ id: "m", sourceId: "site-a", sourceMangaId: "a", sourceUrl: "https://site-a.example/a" })
    const onB = row({ id: "m", sourceId: "site-b", sourceMangaId: "b", sourceUrl: "https://site-b.example/b" })

    it("marks a mirror row that became main as the main row, even with unchanged counts", async () => {
        await db.manga.put(onA)
        await recordMirrorVersions("m", [{ sourceId: "site-b", sourceMangaId: "b", url: "https://site-b.example/b" }])
        await db.versions.update("site-b:b", { latestChapterNumber: 600 })

        await syncLibrary([onB])

        expect((await db.versions.get("site-b:b"))?.observedVia).toBe("own-source")
    })

    it("does not write the main row back for a title that moved to another source after it was read", async () => {
        await db.manga.put(onB)
        await db.versions.put({ ...ownSourceVersion(onA, [], 1), observedVia: "mirror-check", latestChapterNumber: 1 })

        await ensureOwnSourceVersions([onA])

        expect(await db.versions.get("site-a:a")).toMatchObject({ observedVia: "mirror-check", latestChapterNumber: 1 })
    })
})

describe("ensureOwnSourceVersions against a library that changed after it was read", () => {
    const title = (slug: string) =>
        row({
            id: `site-a:manga:${slug}`,
            sourceId: "site-a",
            sourceMangaId: slug,
            sourceUrl: `https://site-a.example/${slug}`,
            title: slug
        })

    it("does not write a row back for a title removed after the library was read", async () => {
        await ensureOwnSourceVersions([title("gone")])

        expect(await listAllVersions()).toEqual([])
    })

    it("keeps the row of a title added after the library was read", async () => {
        const added = title("new")
        await db.manga.put(added)
        await ensureOwnSourceVersions([added])

        await ensureOwnSourceVersions([])

        expect((await listAllVersions()).map(v => v.id)).toEqual(["site-a:new"])
    })
})

describe("recordMirrorVersions", () => {
    it("records cross-source versions, skipping the tracked source and non-http urls", async () => {
        await db.manga.put(row())
        await syncLibrary([row()]) // tracked own-source (webtoons)
        await recordMirrorVersions("webtoons:manga:tower", [
            { sourceId: "webtoons", url: "https://www.webtoons.com/dup" }, // same source -> skipped
            { sourceId: "mangadex", sourceMangaId: "abc", url: "https://mangadex.org/title/abc", latestChapter: "700" },
            { sourceId: "evil", url: "javascript:alert(1)" } // non-http -> skipped
        ])
        const all = await listAllVersions()
        expect(all.filter(v => v.sourceId === "webtoons")).toHaveLength(1) // only the own-source row
        expect(all.some(v => v.url.startsWith("javascript:"))).toBe(false)
        const md = all.find(v => v.sourceId === "mangadex")
        expect(md).toMatchObject({
            workKey: "title:tower of god",
            latestChapterNumber: 700,
            observedVia: "mirror-check"
        })
    })

    it("gives the ranker a 2-version pool to compare (enables the hint)", async () => {
        await db.manga.put(row({ latestChapterNumber: 100 }))
        await syncLibrary([row({ latestChapterNumber: 100 })])
        await recordMirrorVersions("webtoons:manga:tower", [
            { sourceId: "mangadex", sourceMangaId: "abc", url: "https://mangadex.org/title/abc", latestChapter: "300" }
        ])
        const forWork = await db.versions.where("workKey").equals("title:tower of god").toArray()
        expect(forWork.length).toBe(2)
    })
})

describe("import validation (security)", () => {
    it("drops a version whose url is not http(s) (javascript: injection)", async () => {
        await syncLibrary([row()])
        const envelope = await exportDatabase()
        // tamper: inject a hostile version that would be navigated to by the panel
        envelope.data.versions = [
            ...(envelope.data.versions ?? []),
            {
                id: "evil:1",
                workKey: "title:tower of god",
                sourceId: "evil",
                sourceMangaId: "1",
                url: "javascript:alert(1)",
                languages: ["en"],
                health: "ok",
                numberingKind: "chapter",
                lastSeenAt: 9_999_999,
                observedVia: "search"
            } as never
        ]
        await db.versions.clear()
        await importDatabase(envelope)
        const all = await listAllVersions()
        expect(all.some(v => v.id === "evil:1")).toBe(false)
        expect(all.some(v => v.url.startsWith("javascript:"))).toBe(false)
    })

    it("drops a version missing its languages array (would crash the ranker)", async () => {
        const envelope = await exportDatabase()
        envelope.data.versions = [
            {
                id: "bad:1",
                workKey: "w",
                sourceId: "s",
                sourceMangaId: "1",
                url: "https://x.com/a",
                health: "ok",
                numberingKind: "chapter",
                lastSeenAt: 1,
                observedVia: "search"
            } as never
        ]
        await db.versions.clear()
        await importDatabase(envelope)
        expect((await listAllVersions()).some(v => v.id === "bad:1")).toBe(false)
    })
})

describe("versions + overrides survive export/import", () => {
    it("round-trips both stores", async () => {
        await syncLibrary([row()])
        await putWorkOverride({ id: "ov1", type: "split", members: ["webtoons:95"], updatedAt: 10 })

        const envelope = await exportDatabase()
        expect(envelope.data.versions).toHaveLength(1)
        expect(envelope.data.workOverrides).toHaveLength(1)

        await db.versions.clear()
        await db.workOverrides.clear()
        await importDatabase(envelope)

        expect(await listAllVersions()).toHaveLength(1)
        expect(await listWorkOverrides()).toEqual([
            { id: "ov1", type: "split", members: ["webtoons:95"], updatedAt: 10 }
        ])
    })

    it("import merges a version by the fresher lastSeenAt", async () => {
        const base = ownSourceVersion(row(), [], 100)
        await db.versions.put({ ...base, latestChapterNumber: 100, lastSeenAt: 100 })
        const envelope = await exportDatabase()
        // make the stored one newer than the envelope's copy
        await db.versions.put({ ...base, latestChapterNumber: 999, lastSeenAt: 500 })

        await importDatabase(envelope) // envelope copy is older (100) -> must not clobber
        const v = (await listAllVersions()).find(x => x.id === versionIdFor("webtoons", "95", "x"))
        expect(v?.latestChapterNumber).toBe(999)
        expect(v?.lastSeenAt).toBe(500)
    })
})
