import { deriveChapterShape } from "./draft"
import type { SiteProfile } from "./profile-schema"
import { samplePathOf } from "./sample-path"

// How releases up to 0.35.3 wrote the number and the series in the chapter address of a site they drafted.
const DRAFTED_NUMBER = "([0-9]{1,6}(?:[._-][0-9]{1,6})?)"
const DRAFTED_SERIES = /\(\[\^\/(?:"'<>)?\]\+\??\)/

// A site an earlier release drafted reads only chapters written like the one it was added from: with its title, its part
// or its page number. The same site drafted again from its own chapter address, which reads every form. Undefined for any
// pattern that release did not write itself, for one read by its link text, and when the two do not name the same series.
export function withEveryChapterForm(profile: SiteProfile): SiteProfile | undefined {
    const { match, series, list } = profile
    if (!match.chapter?.includes(DRAFTED_NUMBER) || !list || list.itemTextPattern) return undefined
    const links = match.chapter
        .slice(1, -1)
        .replace(DRAFTED_SERIES, "{slug}")
        .replace("([0-9]", "(?<chapterNumber>[0-9]")
    if (list.itemPattern !== `href=["'](?<chapterUrl>(?:(?:https?:)?//[^"'/]+)?${links})["']`) return undefined
    const sample = samplePathOf(match.chapter, "some-title")
    const shape = sample === undefined ? undefined : deriveChapterShape(sample)
    if (shape?.mangaMatch !== match.manga || shape.seriesTemplate !== series.urlTemplate) return undefined
    return {
        ...profile,
        match: { ...match, chapter: shape.chapterMatch },
        list: { ...list, itemPattern: shape.itemPattern }
    }
}
