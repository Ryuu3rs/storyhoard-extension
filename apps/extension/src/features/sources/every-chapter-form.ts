import { samplePathOf, withEveryChapterForm, type SiteProfile } from "@amr/source-engine"
import { db } from "../../core/db/database"

// Sites whose chapter addresses all end in the same words ("chapter-12-vf"): those words are the site's, not a title.
const fixedEndings = new Set<string>()

const WORDS_AFTER_NUMBER = /1[-_](?!part[-_])[^/\d]+\/?$/i

// A pattern that names the words after the number and has read two chapters of one title shows that they are the site's.
export async function noteFixedEnding({ id, match }: SiteProfile): Promise<void> {
    fixedEndings.delete(id)
    if (!match.chapter || !WORDS_AFTER_NUMBER.test(samplePathOf(match.chapter, "some-title") ?? "")) return
    const chapter = new RegExp(match.chapter)
    const titles = new Set<string>()
    const again = await db.chapters
        .where("sourceId")
        .equals(id)
        .filter(row => {
            if (!URL.canParse(row.url) || !chapter.test(new URL(row.url).pathname)) return false
            return titles.size === titles.add(row.mangaId).size
        })
        .first()
    if (again) fixedEndings.add(id)
}

// The site as it reads its chapters: one stored by an earlier release takes every form of a chapter address, unless its
// own ending is fixed. The stored row stays as it is.
export function readingEveryForm(site: SiteProfile): SiteProfile {
    return (fixedEndings.has(site.id) ? undefined : withEveryChapterForm(site)) ?? site
}
