import { describe, expect, it } from "vitest"
import { isPublicCoverUrl, isPublicImageUrl, MAX_COVER_URL_LENGTH } from "./cover-url"

const ofLength = (length: number) => "https://reader.example/".padEnd(length, "a")

describe("isPublicCoverUrl", () => {
    it("refuses an address longer than the account takes", () => {
        expect(MAX_COVER_URL_LENGTH).toBe(2000)
        expect(isPublicCoverUrl(ofLength(2000))).toBe(true)
        expect(isPublicCoverUrl(ofLength(2001))).toBe(false)
    })

    it("does not limit the address an image is redirected to", () => {
        expect(isPublicImageUrl(ofLength(5000))).toBe(true)
        expect(isPublicImageUrl("https://127.0.0.1/a.jpg")).toBe(false)
    })
})
