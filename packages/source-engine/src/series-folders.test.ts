import { describe, expect, it } from "vitest"
import { cpuMs } from "./cpu-time.test-support"
import { draftProfileFromChapterPage, type CaptureSignals } from "./draft"
import type { SiteProfile } from "./profile-schema"
import { createSiteAdapter } from "./series-folders"

const ORIGIN = "https://reader.example"
const siteFrom = (path: string) => {
    const signals = { url: ORIGIN + path, links: [], images: [] } as unknown as CaptureSignals
    return createSiteAdapter(draftProfileFromChapterPage(signals)!.profile as SiteProfile)
}
const at = (path: string) => new URL(ORIGIN + path)

// The words a release up to 0.35.3 took for a series, behind folders that are none here.
const FRONT = ["/report", "/privacy", "/blue-orchid", "/webcomics/blue-orchid", "/manga/blue-orchid", "/issue", ""]
const BEHIND = ["/issue", "/issue/7", "/issue/chapter-7", "/en", "/en/history", "/en/7", "/en/issue/7", "/volume-2/7"]
const OTHERS = FRONT.flatMap(front => BEHIND.map(behind => front + behind))

describe.each(["webcomics", "ler", "leitura", "chapter", "episode"])(
    "a site with its chapters straight in /%s",
    folder => {
        const site = siteFrom(`/${folder}/lantern-keeper-chapter-1`)

        it("reads its own chapters", () => {
            const url = at(`/${folder}/iron-harbor-chapter-7`)
            expect([site.match(url), site.parseMangaUrl!(url)?.sourceMangaId]).toEqual(["chapter", "iron-harbor"])
        })

        it("finds no chapter behind a folder that is no series", () => {
            expect(OTHERS.filter(path => site.match(at(path)) === "chapter")).toEqual([])
        })

        it("costs little with a thousand links that are no chapters", () => {
            const links = Array.from({ length: 1000 }, (_, n) => at(`/report-${n}${BEHIND[n % BEHIND.length]}`))
            const before = cpuMs()
            for (const link of links) site.match(link)
            expect(cpuMs() - before).toBeLessThan(500)
        })
    }
)

// Where something else stands between the series and the language, the page of a series is not written in a language.
describe.each(["/read/lantern/volume-1/en/3", "/read/lantern/issue/en/3", "/webcomics/lantern/issue/en/chapter-3"])(
    "a site added from %s",
    path => {
        const site = siteFrom(path)
        const [, area] = path.split("/")

        it.each(["en", "fr"])("has a list for a series whose title is at its page in %s", language => {
            const url = `${ORIGIN}/${area}/harbor/${language}`
            const manga = { manga: { id: "own" }, sourceMangaId: "harbor", url }
            const chapter = path.replace("lantern", "harbor").replace("/en/", `/${language}/`)
            const html = `<a href="${chapter}">Chapter 3</a>`
            expect(site.chapterListRenderUrl!("harbor", url)).toBe(url)
            expect(site.listChaptersFromHtml!({ manga } as never, html).map(row => row.url)).toEqual([ORIGIN + chapter])
        })
    }
)
