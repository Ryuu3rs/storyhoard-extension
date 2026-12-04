import { isPublicHttpsUrl } from "@amr/source-sdk"
import { isAnimatedBlob } from "../animated-image"

const MAX_COVER_BYTES = 2 * 1024 * 1024
const COVER_TIMEOUT_MS = 15_000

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

// Read at most MAX_COVER_BYTES of the body, stopping (and cancelling the transfer) the moment it is
// exceeded, so a hostile host cannot make the worker buffer an unbounded response. A response that
// exposes no stream (test fakes, exotic environments) falls back to blob() with a post-read cap.
async function readBoundedBlob(res: Response): Promise<Blob | undefined> {
    const declared = Number(res.headers?.get?.("content-length"))
    if (Number.isFinite(declared) && declared > MAX_COVER_BYTES) {
        await res.body?.cancel().catch(() => undefined)
        return undefined
    }
    const stream = res.body
    if (!stream || typeof stream.getReader !== "function") {
        const blob = await res.blob()
        return blob.size > MAX_COVER_BYTES ? undefined : blob
    }
    const reader = stream.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        total += value.byteLength
        if (total > MAX_COVER_BYTES) {
            await reader.cancel().catch(() => undefined)
            return undefined
        }
        chunks.push(value)
    }
    return new Blob(chunks as BlobPart[], { type: res.headers?.get?.("content-type")?.split(";")[0]?.trim() ?? "" })
}

// Fetch a remote cover and return it as a Blob for caching in the covers table
// (see cacheCover in ../database). Reuses the size/content-type guard that used
// to gate inlineCover's base64 encoding, minus the encoding step itself - covers
// are cached as Blobs now, never inlined as data: URIs into coverUrl.
// Returns undefined on any failure so callers can treat this as best-effort.
// The body is read under a size cap and a timeout, never as one unbounded blob().
export async function fetchCoverBlob(url: string): Promise<Blob | undefined> {
    const probe = await probeCover(url)
    return "blob" in probe ? probe.blob : undefined
}

// What fetching a cover found. "refused": the cover's own host says nothing is there (gone), so the address is
// not worth showing. "unreadable": nothing could be read from here, which says little about an <img>: a bot
// check or hotlink guard refuses this fetch but may let the page's cookies through, a server can be busy, and
// a host can label an image as text. A caller probing through weeb.ltd's cover route passes `proxied`, since
// that route answers 404 for any failure upstream, a timeout included.
export type CoverProbe = { blob: Blob } | { refused: true } | { unreadable: true }

const GONE_STATUSES = new Set([404, 410])

export async function probeCover(url: string, { proxied = false }: { proxied?: boolean } = {}): Promise<CoverProbe> {
    // A cover URL can come out of a regex over untrusted page HTML. Only a public https URL is ever
    // fetched (never http, loopback, a private-network address or an IP literal), and the host it
    // finally lands on after redirects must pass the same test. The browser fetch API hides the
    // redirect hops, so the final URL is checked before the body is read.
    if (!isPublicCoverUrl(url)) return { refused: true }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), COVER_TIMEOUT_MS)
    try {
        // Note: `Referer` is a forbidden header name per the fetch spec, so a
        // service-worker fetch can never set it - Naver's pstatic.net CDN (which
        // serves Webtoons covers) has been verified to serve images fine without
        // one, so no header is needed here.
        const res = await fetch(url, { credentials: "omit", signal: controller.signal })
        if (!res.ok) return GONE_STATUSES.has(res.status) && !proxied ? { refused: true } : { unreadable: true }
        if (res.url && !isPublicCoverUrl(res.url)) return { refused: true }
        const blob = await readBoundedBlob(res)
        if (!blob || blob.size === 0 || blob.size > MAX_COVER_BYTES || !blob.type.startsWith("image/")) {
            return { unreadable: true }
        }
        if (await isAnimatedBlob(blob)) return { unreadable: true }
        return { blob }
    } catch {
        return { unreadable: true }
    } finally {
        clearTimeout(timer)
    }
}
