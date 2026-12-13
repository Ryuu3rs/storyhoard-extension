import { describe, expect, it } from "vitest"
import { isOnSameSite, isPublicSuffixHost, registrableDomain } from "./site-domain"

describe("registrableDomain", () => {
    it.each([
        ["example.com", "example.com"],
        ["www.example.com", "example.com"],
        ["a.b.example.com", "example.com"],
        ["EXAMPLE.com.", "example.com"],
        ["cdn.example.co.uk", "example.co.uk"],
        ["cdn.example.web.id", "example.web.id"],
        ["img.my-site.github.io", "my-site.github.io"],
        ["img.my-blog.blogspot.co.uk", "my-blog.blogspot.co.uk"],
        ["my-blog.blogspot.de", "my-blog.blogspot.de"]
    ])("%s belongs to %s", (host, domain) => {
        expect(registrableDomain(host)).toBe(domain)
    })

    it.each(["co.uk", "com.au", "in.th", "github.io", "blogspot.com", "blogspot.com.br"])(
        "%s is a suffix, not a site",
        host => {
            expect(isPublicSuffixHost(host)).toBe(true)
        }
    )
})

describe("isOnSameSite", () => {
    it.each([
        ["cdn.example.com", "example.com"],
        ["cdn.example.com", "www.example.com"],
        ["example.com", "www.example.com"],
        ["a.b.example.com", "read.example.com"],
        ["cdn.example.co.uk", "example.co.uk"],
        ["img.my-site.github.io", "my-site.github.io"],
        ["img.my-site.github.io", "www.my-site.github.io"],
        ["img.bucket.region.amazonaws.com", "bucket.region.amazonaws.com"]
    ])("%s is on the site of %s", (host, site) => {
        expect(isOnSameSite(host, site)).toBe(true)
    })

    it.each([
        ["other.com", "example.com"],
        ["example.com.evil.net", "example.com"],
        ["notexample.com", "example.com"],
        ["example.net", "example.com"],
        ["other.co.uk", "example.co.uk"],
        ["co.uk", "example.co.uk"],
        ["other.web.id", "example.web.id"],
        ["other.github.io", "my-site.github.io"],
        ["github.io", "my-site.github.io"],
        ["other.blogspot.co.uk", "my-blog.blogspot.co.uk"],
        ["other.region.amazonaws.com", "bucket.region.amazonaws.com"],
        ["cdn.co.uk", "co.uk"],
        ["a.localhost", "localhost"]
    ])("%s is not on the site of %s", (host, site) => {
        expect(isOnSameSite(host, site)).toBe(false)
    })
})
