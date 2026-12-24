import type { SourceManifest } from "@amr/source-sdk"

// Apart from the adapters, so a page that only needs a source's hosts does not load its scraper.

export const mangadexManifest: SourceManifest = {
    id: "mangadex",
    name: "MangaDex",
    domains: ["mangadex.org", "www.mangadex.org"],
    languages: ["*"],
    capabilities: ["manga", "chapters", "pages"],
    requestRateLimit: {
        requests: 5,
        intervalMs: 1000
    },
    // The API docs require a User-Agent that is not spoofed. A browser-shaped one gets 403
    // "Bot challenge not passed", the extension's own name gets 200 with no cookie.
    identifiedRequestHosts: ["api.mangadex.org"],
    fixtureVersion: 1
}

export const webtoonsManifest: SourceManifest = {
    id: "webtoons",
    name: "WEBTOON",
    domains: ["webtoons.com", "www.webtoons.com"],
    languages: ["en"],
    capabilities: ["pages", "chapters"],
    requestRateLimit: { requests: 2, intervalMs: 1500 },
    fixtureVersion: 1,
    homepage: "https://www.webtoons.com"
}
