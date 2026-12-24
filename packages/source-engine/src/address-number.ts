import { ADDRESS_DECIMAL, addressDecimalText } from "@amr/source-sdk"

const NUMBER_HERE = new RegExp(`^\\d+${ADDRESS_DECIMAL}`, "i")
const WHOLE_AND_PART = /^(\d+)([-_](?:part[-_])?\d+)?$/i

// The chapter number an address spells out, as decimal text, read by a chapter pattern (group 2 the number). The
// pattern only says where the number starts: it can take the first number of a title for a decimal, or leave a decimal
// to the words after it, so ADDRESS_DECIMAL says where the number ends. A pattern that names what follows the whole
// number is not read past it.
export function addressNumberText(chapterMatch: string, pathname: string): string | undefined {
    const pattern = new RegExp(chapterMatch, "d")
    const read = pattern.exec(pathname)
    const captured = read?.[2]
    const span = read?.indices?.[2]
    if (!captured || !span) return undefined
    const parts = WHOLE_AND_PART.exec(captured)
    if (!parts) return captured
    const [, whole, part] = parts
    const byRule = addressDecimalText(NUMBER_HERE.exec(pathname.slice(span[0]))![0])
    if (part || byRule === whole) return byRule
    const takesAnyWords = pattern.test(`${pathname.slice(0, span[1])}-x${pathname.slice(span[1])}`)
    return takesAnyWords ? byRule : whole
}
