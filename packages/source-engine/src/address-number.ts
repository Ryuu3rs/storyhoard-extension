import { ADDRESS_DECIMAL } from "@amr/source-sdk"

const NUMBER_HERE = new RegExp(`^\\d+${ADDRESS_DECIMAL}`)
const WHOLE_AND_PART = /^(\d+)(?:[-_](\d+))?$/

// The chapter number an address spells out, as decimal text, read by a chapter pattern (group 2 the number). Where the
// pattern stops the number is not always where it ends: a pattern that takes any words after it can take the first
// number of a title for a decimal, or leave a decimal to the words, so there ADDRESS_DECIMAL decides. A pattern that
// takes only the site's own fixed ending ("-hq") has already told the two apart.
export function addressNumberText(chapterMatch: string, pathname: string): string | undefined {
    const pattern = new RegExp(chapterMatch, "d")
    const read = pattern.exec(pathname)
    const captured = read?.[2]
    const span = read?.indices?.[2]
    if (!captured || !span) return undefined
    const parts = WHOLE_AND_PART.exec(captured)
    if (!parts) return captured
    const [, whole, part] = parts
    const asCaptured = part === undefined || part.length > 2 ? whole : `${whole}.${part}`
    const byRule = NUMBER_HERE.exec(pathname.slice(span[0]))?.[0].replace(/[-_]/, ".")
    if (byRule === asCaptured) return asCaptured
    const takesAnyWords = pattern.test(`${pathname.slice(0, span[1])}-x${pathname.slice(span[1])}`)
    return takesAnyWords ? byRule : asCaptured
}
