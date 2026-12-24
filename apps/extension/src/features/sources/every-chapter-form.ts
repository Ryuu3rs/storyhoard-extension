import { samplePathOf, withEveryChapterForm, type SiteProfile } from "@amr/source-engine"
import { db } from "../../core/db/database"

// Sites whose chapter addresses all end in the same words ("chapter-12-vf"): those words are the site's, not a title.
const fixedEndings = new Set<string>()
const OPENED_KEY = "chapterFormsOpened"

const WORDS_AFTER_NUMBER = /1[-_](?!part[-_])[^/\d]+\/?$/i

// Whether the words after the number are the site's, told once from what an earlier release recorded: two chapters of one
// title in a row have them, and no chapter of the site is without. A site found open stays open, as from then on its
// chapters with that title are recorded beside all the others.
export async function noteFixedEnding({ id, match }: SiteProfile): Promise<void> {
    fixedEndings.delete(id)
    if (!match.chapter || !WORDS_AFTER_NUMBER.test(samplePathOf(match.chapter, "some-title") ?? "")) return
    const stored = (await browser.storage.local.get(OPENED_KEY))[OPENED_KEY]
    const opened = Array.isArray(stored) ? stored : []
    if (opened.includes(id)) return
    const pattern = new RegExp(match.chapter)
    const rows = await db.chapters.where("sourceId").equals(id).toArray()
    const numbers = rows.map(({ url }) =>
        Number.parseInt((URL.canParse(url) && pattern.exec(new URL(url).pathname)?.[2]) || "")
    )
    const known = new Set(rows.map((row, i) => `${row.mangaId} ${numbers[i]}`))
    if (!numbers.includes(NaN) && rows.some((row, i) => known.has(`${row.mangaId} ${numbers[i]! + 1}`)))
        fixedEndings.add(id)
    else if (rows.length > 0) await browser.storage.local.set({ [OPENED_KEY]: [...opened, id] }).catch(() => undefined)
}

// The site as it reads its chapters: one stored by an earlier release takes every form of a chapter address, unless its
// own ending is fixed. The stored row stays as it is.
export function readingEveryForm(site: SiteProfile): SiteProfile {
    return (fixedEndings.has(site.id) ? undefined : withEveryChapterForm(site)) ?? site
}
