import { createBoundedRequestClient, type FetchFunction, type SourceContext } from "@amr/source-sdk"
import { describe, expect, it } from "vitest"
import { createAdapterFromProfile, siteNameKeys, withoutSiteName } from "./create-adapter-from-profile"
import { parseProfile, type SiteProfile } from "./profile-schema"

const ORIGIN = "https://ulid-reader.test"
const SERIES_ID = "01HZX4N8Q2W6E9R3T7Y5U1I0PA"
const CHAPTER_ID = "01HZX4N8Q2W6E9R3T7Y5U1I0PB"

function profile(): SiteProfile {
    const parsed = parseProfile({
        profileFormat: 2,
        id: "ulid-reader",
        name: "Ulid Reader",
        engine: "generic",
        numberingKind: "chapter",
        origin: ORIGIN,
        domains: ["ulid-reader.test", "www.ulid-reader.test"],
        languages: ["en"],
        capabilities: ["manga"],
        requestRateLimit: { requests: 3, intervalMs: 1000 },
        origins: [`${ORIGIN}/*`],
        match: {
            manga: "^/series/([0-9A-Z]{26})(?:/[^/]*)?/?$",
            chapter: "^/chapters/[0-9A-Z]{26}(?:/.*)?$"
        },
        series: {
            urlTemplate: "/series/{slug}",
            titlePattern: '<meta[^>]+property="og:title"[^>]+content="(?<title>[^"]+)"'
        }
    })
    if (!parsed.ok) throw new Error(parsed.error)
    return parsed.profile
}

function createContext(fixtures: Readonly<Record<string, string>>): SourceContext {
    const fetch: FetchFunction = async url => {
        const body = fixtures[new URL(url).pathname]
        return { ok: body !== undefined, status: body === undefined ? 404 : 200, text: async () => body ?? "" }
    }
    return {
        request: createBoundedRequestClient({
            fetch,
            allowedOrigins: [ORIGIN],
            maxRequests: 20,
            maxResponseBytes: 1_000_000,
            timeoutMs: 1000
        }),
        now: () => 1_700_000_000_000,
        logger: { debug: () => undefined, warn: () => undefined }
    }
}

const seriesPage = (title: string) => `<html><head><meta property="og:title" content="${title}" /></head></html>`

describe("withoutSiteName", () => {
    const keys = siteNameKeys(profile())

    it("takes the site's name off either end of a title", () => {
        expect(withoutSiteName("Solo Leveling | Ulid Reader", keys)).toBe("Solo Leveling")
        expect(withoutSiteName("Solo Leveling - ulid-reader.test", keys)).toBe("Solo Leveling")
        expect(withoutSiteName("UlidReader | Solo Leveling", keys)).toBe("Solo Leveling")
        expect(withoutSiteName("Solo Leveling|Ulid Reader", keys)).toBe("Solo Leveling")
    })

    it("keeps every other part of the title as written", () => {
        expect(withoutSiteName("Kaguya-sama: Love Is War | Ulid Reader", keys)).toBe("Kaguya-sama: Love Is War")
        expect(withoutSiteName("Re:Monster", keys)).toBe("Re:Monster")
        expect(withoutSiteName("Spider - Man | Other Site", keys)).toBe("Spider - Man | Other Site")
    })

    it("does not take the profile's own name for the site's", () => {
        const keys = siteNameKeys({ domains: ["ulid-reader.test"] })
        expect(withoutSiteName("Demo Series | Another Story", keys)).toBe("Demo Series | Another Story")
    })

    it("leaves a title that is only the site's name alone", () => {
        expect(withoutSiteName("Ulid Reader", keys)).toBe("Ulid Reader")
        expect(withoutSiteName("Ulid Reader | Ulid Reader", keys)).toBe("Ulid Reader")
    })
})

describe("a series title read from the series page", () => {
    it("drops the site's name from the og:title", async () => {
        const ctx = createContext({ [`/series/${SERIES_ID}`]: seriesPage("Solo Leveling | Ulid Reader") })
        const adapter = createAdapterFromProfile(profile())
        const manga = await adapter.resolveManga({ url: new URL(`${ORIGIN}/series/${SERIES_ID}`) }, ctx)
        expect(manga.manga.title).toBe("Solo Leveling")
        expect(await adapter.findSeriesBySlug!(SERIES_ID, ctx)).toMatchObject({ title: "Solo Leveling" })
    })

    it("takes the page heading over a share title that pads it with a type tag and reading words", async () => {
        const page =
            `<html><head><meta property="og:title" content="[Manga]: Manga The Shepherd Wizard Read" /></head>` +
            `<body><h1 class="series-name"><span>The Shepherd Wizard</span></h1></body></html>`
        const ctx = createContext({ [`/series/${SERIES_ID}`]: page })
        const adapter = createAdapterFromProfile(profile())
        const manga = await adapter.resolveManga({ url: new URL(`${ORIGIN}/series/${SERIES_ID}`) }, ctx)
        expect(manga.manga.title).toBe("The Shepherd Wizard")
        expect(await adapter.findSeriesBySlug!(SERIES_ID, ctx)).toMatchObject({ title: "The Shepherd Wizard" })
    })

    it("drops a leading type tag even when the page has no heading", async () => {
        const ctx = createContext({ [`/series/${SERIES_ID}`]: seriesPage("[Manhwa] Lantern Keeper | Ulid Reader") })
        const adapter = createAdapterFromProfile(profile())
        const manga = await adapter.resolveManga({ url: new URL(`${ORIGIN}/series/${SERIES_ID}`) }, ctx)
        expect(manga.manga.title).toBe("Lantern Keeper")
    })

    it("keeps the share title when the heading is the site's logo or leaves part of the name out", async () => {
        const adapter = createAdapterFromProfile(profile())
        const logo = createContext({
            [`/series/${SERIES_ID}`]:
                `<html><head><meta property="og:title" content="Lantern Keeper: Embers | Ulid Reader" /></head>` +
                `<body><h1>Ulid Reader</h1></body></html>`
        })
        const short = createContext({
            [`/series/${SERIES_ID}`]:
                `<html><head><meta property="og:title" content="Lantern Keeper: Embers" /></head>` +
                `<body><h1>Lantern Keeper</h1></body></html>`
        })
        const url = new URL(`${ORIGIN}/series/${SERIES_ID}`)
        expect((await adapter.resolveManga({ url }, logo)).manga.title).toBe("Lantern Keeper: Embers")
        expect((await adapter.resolveManga({ url }, short)).manga.title).toBe("Lantern Keeper: Embers")
    })

    it("keeps a name that starts with a type word when the heading says so", async () => {
        const ctx = createContext({
            [`/series/${SERIES_ID}`]:
                `<html><head><meta property="og:title" content="[Manga] Manga Fair Trade Read" /></head>` +
                `<body><h1>Manga Fair Trade</h1></body></html>`
        })
        const adapter = createAdapterFromProfile(profile())
        const manga = await adapter.resolveManga({ url: new URL(`${ORIGIN}/series/${SERIES_ID}`) }, ctx)
        expect(manga.manga.title).toBe("Manga Fair Trade")
    })

    it("files a chapter under its series and the series under its own name", async () => {
        const ctx = createContext({
            [`/chapters/${CHAPTER_ID}`]:
                `<html><head><meta property="og:title" content="Chapter 7 - Solo Leveling | Ulid Reader" /></head>` +
                `<body><a href="/series/${SERIES_ID}/solo-leveling">Solo Leveling</a></body></html>`,
            [`/series/${SERIES_ID}/solo-leveling`]: seriesPage("Solo Leveling | Ulid Reader")
        })
        const adapter = createAdapterFromProfile(profile())
        const resolved = await adapter.resolveChapter({ url: new URL(`${ORIGIN}/chapters/${CHAPTER_ID}`) }, ctx)
        expect(resolved.manga.sourceMangaId).toBe(SERIES_ID)
        expect(resolved.chapter.sortKey).toBe(7)
        const manga = await adapter.resolveManga({ url: new URL(resolved.manga.url) }, ctx)
        expect(manga.manga.title).toBe("Solo Leveling")
    })
})
