// Words that say how an address is built and nothing about the site or the title.
export const FORM_WORDS = new Set(
    (
        "all ar ch chap chapitre chapter chapters comic comics de en ep episode episodes eps es fr html id it ja ko " +
        "list manga manhua manhwa novel page pages part php pl pt read reader ru season series th title titles tr " +
        "v vi view viewer vol volume webtoon zh"
    ).split(" ")
)

const decoded = (part: string) => {
    try {
        return decodeURIComponent(part)
    } catch {
        return part
    }
}

const numberShape = (text: string, taken: number | undefined) =>
    Number(text) === taken
        ? text
        : text
              .split(".")
              .map(({ length }) => `<${length} digit${length === 1 ? "" : "s"}>`)
              .join(".")

// "one-title-chapter-12-57004" as "<name>-chapter-<2 digits>-57004". `taken` is the chapter number that was read from it.
function shapeOfPart(part: string, taken: number | undefined): string {
    const pieces = decoded(part).match(/[\p{L}\p{N}\p{M}]+(?:\.\d+(?![\p{L}\p{N}]))?|[^\p{L}\p{N}\p{M}]+/gu) ?? []
    let words = 0
    const out: string[] = []
    for (const piece of pieces) {
        const [, word, digits] = /^([a-z]*)(\d+(?:\.\d+)?)$/i.exec(piece) ?? []
        if (word !== undefined && digits !== undefined && (word === "" || FORM_WORDS.has(word.toLowerCase())))
            out.push(word.toLowerCase() + numberShape(digits, taken))
        else if (FORM_WORDS.has(piece.toLowerCase())) out.push(piece.toLowerCase())
        else if (/\p{N}/u.test(piece)) out.push(`<code of ${piece.length}>`)
        else if (/\p{L}/u.test(piece)) {
            words += 1
            out.push("<word>")
        } else out.push(/^[-_.,]$/.test(piece) ? piece : "-")
    }
    const shape = out.join("")
    return words > 1 ? shape.replace(/<word>(?:[-_.,]<word>)+/g, "<name>") : shape
}

// How an address is built, without the site, a name or a value in it. The chapter number that was read from its path
// stays, as that number is what the reader sees.
export function addressShape(address: string, taken?: number): string {
    let url: URL
    try {
        url = new URL(address)
    } catch {
        return "not an address"
    }
    const path = url.pathname.split("/").map(part => shapeOfPart(part, taken))
    const fields = [...url.searchParams.keys()].map(key => {
        const name = key.toLowerCase()
        return `${name.split(/[-_]/).every(word => FORM_WORDS.has(word) || word === "no") ? name : "<word>"}=<value>`
    })
    const hash = url.hash.length > 1 ? "#<text>" : ""
    return `${path.join("/")}${fields.length > 0 ? `?${fields.join("&")}` : ""}${hash}`
}
