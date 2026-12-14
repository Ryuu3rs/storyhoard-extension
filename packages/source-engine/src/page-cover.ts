// The cover pattern a drafted profile carries. It names the tag; the tag itself is read by ogImageFrom, since pages
// write its attributes in any order and with either quote.
export const OG_IMAGE_COVER_PATTERN = 'property="og:image" content="(?<cover>[^"]+)"'

const MAX_TAG_LENGTH = 4096
const MAX_TAGS = 2000

// One attribute at the reading position. Each part starts with a character the part before it cannot hold, so a
// match never has to be tried a second way.
const ATTRIBUTE = /[\s/]*([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>]+)))?/y

function attributesOf(tag: string): Map<string, string> | undefined {
    const attributes = new Map<string, string>()
    ATTRIBUTE.lastIndex = 0
    let end = 0
    for (let m = ATTRIBUTE.exec(tag); m; m = ATTRIBUTE.exec(tag)) {
        end = ATTRIBUTE.lastIndex
        const name = m[1]!.toLowerCase()
        if (!attributes.has(name)) attributes.set(name, m[2] ?? m[3] ?? m[4] ?? "")
    }
    return /^[\s/]*>/.test(tag.slice(end)) ? attributes : undefined
}

// The og:image of a page, comments left out. The page is hostile input, so each tag is read once, up to a fixed
// length, and only so many of them.
export function ogImageFrom(html: string): string | undefined {
    const opening = /<!--|<meta(?=[\s/])/gi
    let tags = 0
    for (let m = opening.exec(html); m && tags < MAX_TAGS; m = opening.exec(html)) {
        if (m[0] === "<!--") {
            // "<!-->" is a whole comment.
            const end = html.indexOf("-->", m.index + 2)
            if (end < 0) return undefined
            opening.lastIndex = end + 3
            continue
        }
        tags++
        const attributes = attributesOf(html.slice(opening.lastIndex, opening.lastIndex + MAX_TAG_LENGTH))
        const names = [attributes?.get("property"), attributes?.get("name")]
        const content = attributes?.get("content")?.trim()
        if (content && names.some(name => name?.trim().toLowerCase() === "og:image")) return content
    }
    return undefined
}
