import { describe, expect, it } from "vitest"
import { isPublicHttpsUrl } from "./public-host"
import { isOnSameSite } from "./site-domain"

const mayServe = (raw: string, site: string) => {
    const url = new URL(raw)
    return isPublicHttpsUrl(url) && isOnSameSite(url.hostname, site)
}

describe("isOnSameSite", () => {
    it.each([
        ["reader.example", "reader.example"],
        ["cdn.reader.example", "reader.example"],
        ["cdn.reader.example", "www.reader.example"],
        ["reader.example", "www.reader.example"],
        ["www.reader.example", "reader.example"],
        ["a.b.reader.example", "reader.example"],
        ["img.read.example.com", "read.example.com"],
        ["img.my-site.github.io", "my-site.github.io"]
    ])("%s is on the site %s", (host, site) => {
        expect(isOnSameSite(host, site)).toBe(true)
    })

    it.each([
        ["other.example", "reader.example"],
        ["notreader.example", "reader.example"],
        ["reader.example.evil.net", "reader.example"],
        ["example.com", "read.example.com"],
        ["cdn.example.com", "read.example.com"],
        ["cdn.example.com", "www.read.example.com"],
        ["other.com", "www.com"],
        ["1.2.3.4", "2.3.4"],
        ["", "reader.example"],
        ["other.localhost", "localhost"]
    ])("%s is not on the site %s", (host, site) => {
        expect(isOnSameSite(host, site)).toBe(false)
    })

    it.each([
        "co.uk",
        "com.br",
        "web.id",
        "co.com",
        "io.vn",
        "tokyo.jp",
        "github.io",
        "framer.app",
        "wixstudio.io",
        "fastly.net",
        "is-a.dev",
        "blogspot.co.id"
    ])("two sites under %s stay apart", suffix => {
        expect(mayServe(`https://other.${suffix}/a.jpg`, `reader.${suffix}`)).toBe(false)
        expect(mayServe(`https://${suffix}/a.jpg`, `reader.${suffix}`)).toBe(false)
    })
})

describe("an address that only looks like the site's", () => {
    it.each([
        "https://cdn.reader.example./a.jpg",
        "https://user:pw@cdn.reader.example/a.jpg",
        "https://reader.example@evil.net/a.jpg",
        "https://evil.net\\@reader.example/a.jpg",
        "https://evil.net\\.reader.example/a.jpg",
        "https://evil.net#.reader.example/a.jpg",
        "https://evil.net?.reader.example/a.jpg",
        "https://cdn.reader.example:8443/a.jpg",
        "https://2130706433/a.jpg",
        "https://0x7f.1/a.jpg",
        "https://[::1]/a.jpg",
        "https://[::ffff:127.0.0.1]/a.jpg",
        "https://127.0.0.1./a.jpg",
        "https://\u{ff11}27.0.0.1/a.jpg",
        "https://router/a.jpg",
        "https://router.local/a.jpg",
        "http://cdn.reader.example/a.jpg",
        "data:image/png;base64,AAAA",
        "blob:https://reader.example/1",
        "https://reader.ex\u{430}mple/a.jpg"
    ])("%s is refused", raw => {
        expect(mayServe(raw, "reader.example")).toBe(false)
    })

    it.each([
        "https://CDN.Reader.Example/a.jpg",
        "https://cdn\u{3002}reader\u{3002}example/a.jpg",
        "https://cdn.reader.example:443/a.jpg"
    ])("%s is the site", raw => {
        expect(mayServe(raw, "reader.example")).toBe(true)
    })

    it("compares an international name by its encoded form", () => {
        expect(mayServe("https://cdn.b\u{fc}cher.example/a.jpg", "xn--bcher-kva.example")).toBe(true)
        expect(mayServe("https://cdn.bucher.example/a.jpg", "xn--bcher-kva.example")).toBe(false)
    })
})
