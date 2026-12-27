import { readFileSync } from "node:fs"
import { expect, it } from "vitest"
import { createAdapterFromProfile, createSiteAdapter, withEveryChapterForm, type SiteProfile } from "@amr/source-engine"
import { FORMS, siteOf } from "../../test-support/chapter-sites"
import { HARBOR, LANTERN, SHAPES } from "../../test-support/folder-sites"
import { rowsOf, type SavedDevice } from "../../test-support/whole-worker"

// Every site that 0.35.3 stored in the two libraries kept from it, against addresses of every form, folder and page:
// what a stored site read by itself is read as before, whatever this version reads besides.

const stored = ["library.json", "folders.json"].flatMap(name => {
    const file = new URL(`../../../fixtures/released-0.35.3/${name}`, import.meta.url)
    const device = JSON.parse(readFileSync(file, "utf8")) as SavedDevice
    return rowsOf<{ profile: SiteProfile }>(device, "archProfiles").map(({ profile }) => profile)
})
const inFolders = [LANTERN, HARBOR, { ...HARBOR, name: "it" }, { ...LANTERN, name: "help", genre: "it" }]
const pathsOf = (profile: SiteProfile): string[] => {
    const name = profile.id.replace(/\.example$/, "")
    const own = Object.keys(FORMS).map(form => {
        const { path = (series: string, ending: string) => `/manga/${series}/chapter-${ending}` } = FORMS[form]!
        return [name, "other-series"].flatMap(series => [path(series, "11"), path(series, "11-5"), `/manga/${series}`])
    })
    const shaped = Object.values(SHAPES).flatMap(shape =>
        inFolders.flatMap(series => [...shape.pages(series), shape.chapter(series, 2), shape.chapter(series, 6)])
    )
    const paths = [...new Set([...own.flat(), new URL(siteOf("plain", "x").seriesUrl).pathname, ...shaped])]
    return paths.flatMap(path => [path, `${path}/3`, `${path}/page-2`, `/en${path}`, `${path}/volume-2`, `${path}/en`])
}

it("a site stored by 0.35.3 reads every address it did as the same series and chapter", () => {
    expect(stored.length).toBeGreaterThan(20)
    let read = 0
    for (const profile of stored) {
        for (const site of [profile, withEveryChapterForm(profile) ?? profile]) {
            const before = createAdapterFromProfile(site)
            const now = createSiteAdapter(site)
            for (const path of pathsOf(site)) {
                const url = new URL(path, site.origin)
                if (before.match(url) === "none") continue
                read++
                const seen = (adapter: typeof before) => [
                    adapter.match(url),
                    adapter.parseMangaUrl!(url),
                    adapter.chapterNumberOf!(url)
                ]
                expect(seen(now), `${site.id} ${path}`).toEqual(seen(before))
            }
        }
    }
    expect(read).toBeGreaterThan(200)
})
