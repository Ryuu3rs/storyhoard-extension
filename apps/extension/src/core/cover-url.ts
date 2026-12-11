import { isPublicHttpsUrl } from "@amr/source-sdk"

// The only cover addresses kept on a row: a refused one would still be loaded by <img> on every view.
export function isPublicCoverUrl(raw: unknown): raw is string {
    if (typeof raw !== "string") return false
    try {
        return isPublicHttpsUrl(new URL(raw))
    } catch {
        return false
    }
}

export const MAX_COVER_URL_LENGTH = 2048

// A cover named in a server answer: public https and a sane length, or none. A longer one is refused, not
// cut, since a cut address is another address.
export function publicCoverOrNull(raw: unknown): string | null {
    return typeof raw === "string" && raw.length <= MAX_COVER_URL_LENGTH && isPublicCoverUrl(raw) ? raw : null
}
