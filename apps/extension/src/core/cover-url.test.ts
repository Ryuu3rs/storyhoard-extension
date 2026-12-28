import { describe, expect, it } from "vitest"
import { isPersonalUrl, isPublicCoverUrl, isPublicImageUrl, MAX_COVER_URL_LENGTH } from "./cover-url"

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

describe("isPersonalUrl", () => {
    const picture = "https://img.reader.example/covers/lantern.jpg"

    it.each([
        "token=abc",
        "accessToken=abc",
        "auth_token=abc",
        "sig=abc",
        "Signature=abc&Key-Pair-Id=K1&Policy=p",
        "expires=1798417813",
        "exp=1798417813",
        "X-Amz-Expires=900",
        "X-Goog-Date=20261228",
        "uid=481516",
        "user_id=481516",
        "userId=481516",
        "sessionid=1",
        "w=300&hmac=abc",
        "t=1798417813",
        "e=1798417813123",
        "verify=1798417813-Xy7k",
        "ver=1712345678",
        "st=Xy7kQ2mZp0&e=1798417813",
        "x=4f0c1d2e3b4a5968778695a4b3c2d1e0",
        `url=${encodeURIComponent("https://cdn.example/a.jpg?token=abc")}`
    ])("%s", query => expect(isPersonalUrl(`${picture}?${query}`)).toBe(true))

    it.each([
        "",
        "w=300&h=435&q=80",
        "resize=300%2C435&ssl=1",
        "v=4f0c1d2e3b4a5968778695a4b3c2d1e0",
        "ver=6.4.2",
        "v=3",
        "ver=1.2",
        "v=1712345678",
        "1798417813",
        "id=1024&size=large",
        "file=the-lantern-keepers-oath-volume-one-cover.jpg",
        `url=${encodeURIComponent("https://cdn.example/covers/lantern-keeper/a.jpg?w=300")}&w=640`
    ])("not: %s", query => expect(isPersonalUrl(`${picture}?${query}`)).toBe(false))
})
