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

// What sizes a picture or tells its versions apart.
const HARMLESS_PARAM =
    /^(?:w|h|width|height|size|resize|fit|crop|q|quality|format|fm|auto|dpr|ssl|strip|ver|version|rev)$/
// What signs an address, ends it, or tells whose it is.
const PERSONAL_PARAM =
    /(?:token|signature|secret|session|passw|credential|expir)|(?:^|-)(?:sig|sign|hmac|auth|jwt|sid|sess|exp|user|usr|uid|userid|uuid|member|account|email|key|apikey|policy|nonce|ticket|hdnts|hdnea|amz|goog)(?:-|$)/
const LONGEST_PLAIN_VALUE = 24
// Seconds or milliseconds since 1970, of these decades: when an address was signed, or ends.
const TIME = /(?:^|\D)[12]\d{9}(?:\d{3})?(?:\D|$)/

// Whether an address says something of the person it was made for: such a one stops working, and is not to be stored or
// synced. A long value under an unknown name counts too.
export function isPersonalUrl(raw: string): boolean {
    const url = new URL(raw)
    if (url.username || url.password) return true
    return [...url.searchParams].some(([name, value]) => {
        const key = name
            .replace(/([a-z])([A-Z])/g, "$1-$2")
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
        // Many sites tell the versions of a picture apart by the time it was changed.
        if (key === "v") return false
        if (PERSONAL_PARAM.test(key)) return true
        // An image route names the picture it loads by its address.
        if (/^https?:/i.test(value)) return !URL.canParse(value) || isPersonalUrl(value)
        if (TIME.test(value)) return true
        if (HARMLESS_PARAM.test(key)) return false
        return value.length > LONGEST_PLAIN_VALUE && !/\.(?:jpe?g|png|webp|avif|gif)$/i.test(value)
    })
}

// A cover named in a server answer: public https and a sane length, or none.
export function publicCoverOrNull(raw: unknown): string | null {
    return isPublicCoverUrl(raw) ? raw : null
}
