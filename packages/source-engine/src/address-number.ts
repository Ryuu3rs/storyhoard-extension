import { ADDRESS_DECIMAL, addressDecimalText } from "@amr/source-sdk"

const NUMBER_HERE = new RegExp(`^\\d+${ADDRESS_DECIMAL}`, "i")
const SITE_WORDS = /^[-_](?!(?:second|minute|hour|day|night|week|month|year)s?(?![a-z\d])|v[-_]1(?!\d))[^\d/]/i
const WHOLE_AND_PART = /^(\d+)([-_](?:part[-_])?\d+)?$/i

// The chapter number an address spells out, as decimal text, read by a chapter pattern (group 2 the number). The
// pattern only says where the number starts: it can take the first number of a title for a decimal, or leave a decimal
// to the words after it, so ADDRESS_DECIMAL says where the number ends. A pattern that names what follows the whole
// number is not read past it, and one that names the words after the number says that these are the site's, so one or
// two digits in front of them are a decimal ("chapter-12-5-vf"), unless the words count something
// ("chapter-14-2-years-later"). `ownEnding`: the pattern was drawn from this very address, so its words say nothing.
export function addressNumberText(chapterMatch: string, pathname: string, ownEnding = false): string | undefined {
    const pattern = new RegExp(chapterMatch, "d")
    const read = pattern.exec(pathname)
    const captured = read?.[2]
    const span = read?.indices?.[2]
    if (!captured || !span) return undefined
    const parts = WHOLE_AND_PART.exec(captured)
    if (!parts) return captured
    const [, whole, part] = parts
    const byRule = addressDecimalText(NUMBER_HERE.exec(pathname.slice(span[0]))![0])
    const ending = pathname.slice(span[1])
    const takesAnyWords = () => pattern.test(`${pathname.slice(0, span[1])}-x${ending}`)
    if (!part) return byRule === whole || takesAnyWords() ? byRule : whole
    const isSitesEnding = !ownEnding && /^[-_]\d\d?$/.test(part) && SITE_WORDS.test(ending) && !takesAnyWords()
    return byRule === whole && isSitesEnding ? addressDecimalText(captured) : byRule
}
