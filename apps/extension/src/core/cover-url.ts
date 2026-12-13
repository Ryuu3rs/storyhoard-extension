import { isPublicHttpsUrl } from "@amr/source-sdk"

// The longest address the account takes. A longer one is refused, not cut, since a cut address is another address.
export const MAX_COVER_URL_LENGTH = 2000

// The only cover addresses kept on a row: a refused one would still be loaded by <img> on every view.
export function isPublicCoverUrl(raw: unknown): raw is string {
    return isPublicImageUrl(raw) && raw.length <= MAX_COVER_URL_LENGTH
}

// An address an image may be downloaded from, whatever its length: a redirect often ends on a long signed one.
export function isPublicImageUrl(raw: unknown): raw is string {
    if (typeof raw !== "string") return false
    try {
        return isPublicHttpsUrl(new URL(raw))
    } catch {
        return false
    }
}

// A picture a site or catalog serves in place of a missing cover. A site icon stands in for missing art too: the
// MAL catalog hands out its own touch icon for an entry with no image.
const PLACEHOLDER_FILE =
    /^(1x1|blank|spacer|placeholder|loading|loader|spinner|lazy|default|no-?image|no-?cover|favicon|apple-touch-icon(-\d+(x\d+)?)?)$/i

export function isPlaceholderCoverUrl(url: string | undefined): boolean {
    if (!url) return false
    if (/^data:image\/svg/i.test(url)) return true
    const path = url.split(/[?#]/)[0] ?? url
    const file = (path.split("/").pop() ?? "").replace(/\.[a-z0-9]+$/i, "")
    return PLACEHOLDER_FILE.test(file) || /^\d{1,2}x\d{1,2}$/.test(file)
}

// A cover named in a server answer: public https and a sane length, or none.
export function publicCoverOrNull(raw: unknown): string | null {
    return isPublicCoverUrl(raw) ? raw : null
}
