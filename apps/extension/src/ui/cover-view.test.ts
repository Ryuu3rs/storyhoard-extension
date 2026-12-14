import { describe, expect, it } from "vitest"
import { blursCover, coverAddress, savedCoverQuery } from "./cover-view"

const REMOTE = "https://img.example/a.jpg"
const FIXED = "https://account.example/a.jpg"
const SAVED = { a: "blob:saved-a" }
const none = new Set<string>()

describe("coverAddress", () => {
    it("shows the saved image, then the remote one, then nothing", () => {
        const manga = { id: "a", coverUrl: REMOTE }
        expect(coverAddress(manga, SAVED, none)).toBe("blob:saved-a")
        expect(coverAddress(manga, {}, none)).toBe(REMOTE)
        expect(coverAddress(manga, SAVED, new Set(["blob:saved-a"]))).toBe(REMOTE)
        expect(coverAddress(manga, SAVED, new Set(["blob:saved-a", REMOTE]))).toBeUndefined()
        expect(coverAddress({ id: "b" }, SAVED, none)).toBeUndefined()
    })

    it("tries again when the title's address changes", () => {
        const failed = new Set([REMOTE])
        expect(coverAddress({ id: "a", coverUrl: REMOTE }, {}, failed)).toBeUndefined()
        expect(coverAddress({ id: "a", coverUrl: "https://img.example/new.jpg" }, {}, failed)).toBe(
            "https://img.example/new.jpg"
        )
    })

    it("shows the cover the account fixed, and the saved image once that one is dead", () => {
        const manga = { id: "a", coverUrl: FIXED, displayCoverUrl: FIXED }
        expect(coverAddress(manga, SAVED, none)).toBe(FIXED)
        expect(coverAddress(manga, SAVED, new Set([FIXED]))).toBe("blob:saved-a")
    })
})

describe("savedCoverQuery", () => {
    it("asks for the saved image of a fixed cover only once that cover failed", () => {
        const titles = [
            { id: "a", coverUrl: FIXED, displayCoverUrl: FIXED },
            { id: "b", coverUrl: REMOTE }
        ]
        expect(savedCoverQuery(titles, none)).toEqual([{ id: "a", displayCoverUrl: FIXED }, { id: "b" }])
        expect(savedCoverQuery(titles, new Set([FIXED]))).toEqual([{ id: "a" }, { id: "b" }])
    })

    it("knows a failed cover by the address it was shown from", () => {
        const proxied = "https://uploads.mangadex.org/covers/x.jpg"
        const manga = { id: "a", coverUrl: proxied, displayCoverUrl: proxied }
        const shown = coverAddress(manga, {}, none)!
        expect(shown).not.toBe(proxied)
        expect(savedCoverQuery([manga], new Set([shown]))).toEqual([{ id: "a" }])
    })
})

describe("blursCover", () => {
    it("blurs adult covers unless the setting is off, and until it is known", () => {
        expect(blursCover({ nsfw: true }, undefined)).toBe(true)
        expect(blursCover({ nsfw: true }, { blurNsfw: true })).toBe(true)
        expect(blursCover({ nsfw: true }, { blurNsfw: false })).toBe(false)
        expect(blursCover({}, undefined)).toBe(false)
    })
})
