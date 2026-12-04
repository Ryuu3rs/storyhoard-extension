import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it, vi } from "vitest"
import { fetchCoverBlob, probeCover } from "./covers"

function okResponse(url: string, type = "image/jpeg") {
    return { ok: true, url, blob: async () => new Blob(["cover"], { type }) }
}

afterEach(() => {
    vi.unstubAllGlobals()
})

// A two-frame GIF: what a site serves when it answers a cover address with its loading animation.
const GIF_HEAD = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0, 0x80, 0, 0, 0, 0, 0, 255, 255, 255]
const GIF_FRAME = [0x21, 0xf9, 4, 0, 10, 0, 0, 0, 0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x44, 0x01, 0]
const ANIMATED_GIF = new Uint8Array([...GIF_HEAD, ...GIF_FRAME, ...GIF_FRAME, 0x3b])

describe("fetchCoverBlob", () => {
    it("fetches a public https cover", async () => {
        const fetchMock = vi.fn(async (url: string) => okResponse(url))
        vi.stubGlobal("fetch", fetchMock)
        const blob = await fetchCoverBlob("https://cdn.reader.example/c.jpg")
        expect(blob?.type).toBe("image/jpeg")
        expect(fetchMock).toHaveBeenCalledWith("https://cdn.reader.example/c.jpg", {
            credentials: "omit",
            signal: expect.any(AbortSignal)
        })
    })

    it.each([
        "http://cdn.reader.example/c.jpg",
        "https://127.0.0.1/c.jpg",
        "https://localhost/c.jpg",
        "https://192.168.0.10/c.jpg",
        "https://[::1]/c.jpg",
        "https://nas.local/c.jpg",
        "https://cdn.reader.example:8443/c.jpg",
        "https://user:pw@cdn.reader.example/c.jpg",
        "file:///etc/passwd",
        "javascript:alert(1)",
        "not a url"
    ])("never fetches %s", async raw => {
        const fetchMock = vi.fn()
        vi.stubGlobal("fetch", fetchMock)
        expect(await fetchCoverBlob(raw)).toBeUndefined()
        expect(fetchMock).not.toHaveBeenCalled()
    })

    it("discards a cover that redirected to a loopback address", async () => {
        const blobSpy = vi.fn(async () => new Blob(["secret"], { type: "image/png" }))
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => ({ ok: true, url: "https://127.0.0.1/admin.png", blob: blobSpy }))
        )
        expect(await fetchCoverBlob("https://cdn.reader.example/c.jpg")).toBeUndefined()
        expect(blobSpy).not.toHaveBeenCalled()
    })

    it("discards a cover that redirected to plain http", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => okResponse("http://cdn.reader.example/c.jpg"))
        )
        expect(await fetchCoverBlob("https://cdn.reader.example/c.jpg")).toBeUndefined()
    })

    it("discards an animated cover, which is a loading animation, not the art", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async (url: string) => ({
                ok: true,
                url,
                blob: async () => new Blob([ANIMATED_GIF], { type: "image/png" })
            }))
        )
        expect(await fetchCoverBlob("https://cdn.reader.example/c.png")).toBeUndefined()
    })

    it("still rejects non-image and failed responses", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async (url: string) => okResponse(url, "text/html"))
        )
        expect(await fetchCoverBlob("https://cdn.reader.example/c.jpg")).toBeUndefined()
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => ({ ok: false, url: "https://cdn.reader.example/c.jpg" }))
        )
        expect(await fetchCoverBlob("https://cdn.reader.example/c.jpg")).toBeUndefined()
    })

    it("refuses an over-cap declared Content-Length without reading the body", async () => {
        const blobSpy = vi.fn(async () => new Blob(["x"], { type: "image/png" }))
        const cancel = vi.fn(async () => undefined)
        const getReader = vi.fn()
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => ({
                ok: true,
                url: "https://cdn.reader.example/c.jpg",
                headers: new Headers({ "content-length": String(50 * 1024 * 1024), "content-type": "image/jpeg" }),
                body: { getReader, cancel },
                blob: blobSpy
            }))
        )
        expect(await fetchCoverBlob("https://cdn.reader.example/c.jpg")).toBeUndefined()
        expect(blobSpy).not.toHaveBeenCalled()
        expect(getReader).not.toHaveBeenCalled()
        expect(cancel).toHaveBeenCalled()
    })

    it("stops reading a streamed body that grows past the cap even when it declares no length", async () => {
        let reads = 0
        const cancel = vi.fn(async () => undefined)
        const reader = {
            read: vi.fn(async () => {
                reads++
                return reads > 1000
                    ? { done: true, value: undefined }
                    : { done: false, value: new Uint8Array(1024 * 1024) }
            }),
            cancel
        }
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => ({
                ok: true,
                url: "https://cdn.reader.example/c.jpg",
                headers: new Headers({ "content-type": "image/jpeg" }),
                body: { getReader: () => reader },
                blob: vi.fn()
            }))
        )
        expect(await fetchCoverBlob("https://cdn.reader.example/c.jpg")).toBeUndefined()
        expect(reads).toBeLessThanOrEqual(3)
        expect(cancel).toHaveBeenCalled()
    })

    it("reads a small streamed cover into a typed blob", async () => {
        const chunks = [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])]
        const reader = {
            read: vi.fn(async () => {
                const value = chunks.shift()
                return value ? { done: false, value } : { done: true, value: undefined }
            }),
            cancel: vi.fn()
        }
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => ({
                ok: true,
                url: "https://cdn.reader.example/c.jpg",
                headers: new Headers({ "content-type": "image/webp; charset=binary", "content-length": "5" }),
                body: { getReader: () => reader }
            }))
        )
        const blob = await fetchCoverBlob("https://cdn.reader.example/c.jpg")
        expect(blob?.type).toBe("image/webp")
        expect(blob?.size).toBe(5)
    })

    it("aborts a fetch that never answers", async () => {
        vi.useFakeTimers()
        try {
            let aborted = false
            vi.stubGlobal(
                "fetch",
                vi.fn(
                    (_url: string, init: { signal: AbortSignal }) =>
                        new Promise((_resolve, reject) => {
                            init.signal.addEventListener("abort", () => {
                                aborted = true
                                reject(new Error("aborted"))
                            })
                        })
                )
            )
            const pending = fetchCoverBlob("https://cdn.reader.example/c.jpg")
            await vi.advanceTimersByTimeAsync(20_000)
            expect(await pending).toBeUndefined()
            expect(aborted).toBe(true)
        } finally {
            vi.useRealTimers()
        }
    })
})

describe("probeCover", () => {
    const answer = (status: number, type: string) =>
        vi.fn(async (url: string) => ({
            ok: status >= 200 && status < 300,
            status,
            url,
            headers: new Headers({ "content-type": type }),
            blob: async () => new Blob(["x"], { type })
        }))

    it("calls a cover its own host says is gone dead", async () => {
        vi.stubGlobal("fetch", answer(404, "text/html"))
        expect(await probeCover("https://reader.example/covers/gone.jpg")).toEqual({ refused: true })
        vi.stubGlobal("fetch", answer(410, "text/html"))
        expect(await probeCover("https://reader.example/covers/gone.jpg")).toEqual({ refused: true })
    })

    it("does not call a bot check or hotlink guard dead, since the page's <img> may pass it", async () => {
        vi.stubGlobal("fetch", answer(403, "text/html; charset=UTF-8"))
        expect(await probeCover("https://reader.example/og/comics/a.jpg")).toEqual({ unreadable: true })
        vi.stubGlobal("fetch", answer(401, "text/html"))
        expect(await probeCover("https://reader.example/og/comics/a.jpg")).toEqual({ unreadable: true })
    })

    it("does not call a 404 from the cover route dead, since it answers 404 for any failure upstream", async () => {
        vi.stubGlobal("fetch", answer(404, "image/svg+xml"))
        expect(await probeCover("https://weeb.ltd/api/cover?u=x", { proxied: true })).toEqual({ unreadable: true })
    })

    it("does not call an image labelled as text dead", async () => {
        vi.stubGlobal("fetch", answer(200, "text/plain"))
        expect(await probeCover("https://cdn.reader.example/c.jpg")).toEqual({ unreadable: true })
    })

    it("does not call a busy server dead", async () => {
        vi.stubGlobal("fetch", answer(503, "text/html"))
        expect(await probeCover("https://reader.example/c.jpg")).toEqual({ unreadable: true })
    })

    it("does not call a host this extension cannot read dead", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => {
                throw new TypeError("Failed to fetch")
            })
        )
        expect(await probeCover("https://cdn.reader.example/c.webp")).toEqual({ unreadable: true })
    })

    it("returns the image when it fetches", async () => {
        vi.stubGlobal("fetch", answer(200, "image/webp"))
        const probe = await probeCover("https://cdn.reader.example/c.webp")
        expect("blob" in probe && probe.blob.type).toBe("image/webp")
    })
})

describe("fetchCoverBlob callers", () => {
    it("fetch every cover through the cover route helper, so an official-source cover never hits its bot check", () => {
        const src = fileURLToPath(new URL("..", import.meta.url))
        const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter(
            f => f.endsWith(".ts") && !f.endsWith(".test.ts") && !/background[\\/]covers\.ts$/.test(f)
        )
        const calls: string[] = []
        for (const file of files) {
            const text = readFileSync(join(src, file), "utf8")
            for (const m of text.matchAll(/(?:fetchCoverBlob|probeCover)\(([^)\n]*)/g)) {
                if (!text.slice(0, m.index).endsWith("function ")) calls.push(`${file}: ${m[0]}`)
            }
        }
        expect(calls.length).toBeGreaterThan(0)
        expect(calls.filter(c => !/(?:fetchCoverBlob|probeCover)\(proxiedCoverUrl\(/.test(c))).toEqual([])
    })
})
