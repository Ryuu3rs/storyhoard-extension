// What a user-added source is allowed to be and to reach. A profile is untrusted data: it is built
// from a page the user visited, and it also comes back through backup restore and sync pull, which
// only re-check its shape. These checks are the scope gate that runs on every registration, so a
// tampered profile cannot claim a wildcard TLD, a loopback or private-network origin, or one of the
// extension's own hosts.

import {
    LIST_SOURCES,
    MAX_RENDERED_SELECTOR_LENGTH,
    NUMBER_SOURCES,
    interpolate,
    regexComplexityIssue,
    type InterpolationScope,
    type SiteProfile
} from "@amr/source-engine"
import { isNonPublicHost, matchesSourceDomain } from "@amr/source-sdk"
import { ANILIST_API_ORIGIN, GITHUB_API_ORIGIN, METADATA_COVER_ORIGINS, SOURCE_ORIGINS } from "./permissions"

// The extension's own services and accounts, never a reader to add.
const FIRST_PARTY_HOSTS = ["weeb.ltd", "anilist.co", "myanimelist.net", "github.com"]

// "https://*.host/*", "*://host/*", "https://host:8443/x" -> "host". Undefined for anything else.
function hostOfOriginPattern(pattern: string): string | undefined {
    const match = /^(?:\*|https?):\/\/(?:\*\.)?([^/*:]+)(?::\d+)?(?:\/.*)?$/i.exec(pattern.trim())
    return match?.[1]?.toLowerCase()
}

function envOrigins(): string[] {
    const env = import.meta.env as Record<string, string | undefined>
    return [env["VITE_COMMUNITY_API_ORIGIN"], env["VITE_METADATA_API_ORIGIN"], env["VITE_WEEB_SITE_ORIGIN"]].filter(
        (value): value is string => typeof value === "string" && value !== ""
    )
}

// Every host the manifest holds required host access to (bundled sources, GitHub, AniList, cover
// CDNs) plus the build-time service origins, plus the first-party hosts. A user-added source can
// never be one of these or a subdomain of one. Built per call so a build-time env value is honoured.
export function reservedHosts(): Set<string> {
    const patterns = [
        ...SOURCE_ORIGINS,
        GITHUB_API_ORIGIN,
        ANILIST_API_ORIGIN,
        ...METADATA_COVER_ORIGINS,
        "https://weeb.ltd/*",
        ...envOrigins()
    ]
    const hosts = new Set<string>(FIRST_PARTY_HOSTS)
    for (const pattern of patterns) {
        const host = hostOfOriginPattern(pattern)
        if (host) hosts.add(host)
    }
    return hosts
}

function isReservedHost(host: string): boolean {
    for (const reserved of reservedHosts()) {
        if (host === reserved || host.endsWith(`.${reserved}`)) return true
    }
    return false
}

// Only a public https site with a real hostname can be added: no loopback, private-network,
// IP-literal, trailing-dot or explicit-port origins, no embedded credentials, and none of the
// extension's own services or already-supported sources.
export function isAddableUrl(url: URL): boolean {
    if (url.protocol !== "https:" || url.port !== "" || url.username !== "" || url.password !== "") return false
    const host = url.hostname.toLowerCase()
    if (isNonPublicHost(host)) return false
    return !isReservedHost(host)
}

// A page whose site can be added as a source. A name with a character outside letters, digits and hyphens
// (reader_x.example) is refused here, and only here: ids are built from the host with those characters folded, so
// the source would share an id with another site. Such a host is still observed as a detected site.
export function isAddableSiteUrl(url: URL): boolean {
    return isAddableUrl(url) && HOST_PATTERN.test(url.hostname.toLowerCase())
}

export function withoutWww(host: string): string {
    return host
        .toLowerCase()
        .replace(/\.$/, "")
        .replace(/^www\./, "")
}

// True when a host is one of the domains, counting www.<domain> and <domain> as the same site. Only the
// www twin: a deeper subdomain or a parent domain is another site.
export function onSourceDomain(host: string, domains: readonly string[]): boolean {
    if (matchesSourceDomain(host, domains)) return true
    return matchesSourceDomain(
        withoutWww(host),
        domains.map(domain => (domain.startsWith("*.") ? domain : withoutWww(domain)))
    )
}

// A rendered-list selector is plain CSS text that the panel hands to querySelectorAll on the user's own
// page: length-capped, and free of the braces and angle brackets that would carry a rule or markup.
function isSafeSelector(selector: string | undefined): boolean {
    return (
        selector === undefined ||
        (selector.length > 0 && selector.length <= MAX_RENDERED_SELECTOR_LENGTH && !/[{}<]/.test(selector))
    )
}

const HOST_PATTERN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/
const MAX_DOMAINS = 10

// Hosts that are a registry or a shared-hosting suffix, not one site: whoever controls a name under
// them is unrelated to whoever controls the suffix, so a profile can never claim the suffix itself
// (and so can never scope itself over every tenant). A conservative screen, not a full public
// suffix list: country second-level registries (co.uk, com.au, ...) by shape, and the common
// shared-hosting suffixes by name. A site hosted AT a name under one (my-site.github.io) is fine.
const REGISTRY_SUFFIX = /^(?:ac|co|com|ed|edu|go|gov|gob|id|ltd|me|mil|ne|net|nom|or|org|plc|sch)\.[a-z]{2}$/
const SHARED_HOSTING_SUFFIXES = new Set([
    "github.io",
    "gitlab.io",
    "pages.dev",
    "workers.dev",
    "r2.dev",
    "vercel.app",
    "netlify.app",
    "herokuapp.com",
    "blogspot.com",
    "wordpress.com",
    "wixsite.com",
    "weebly.com",
    "web.app",
    "firebaseapp.com",
    "appspot.com",
    "onrender.com",
    "fly.dev",
    "glitch.me",
    "repl.co",
    "azurewebsites.net",
    "cloudfront.net",
    "amazonaws.com",
    "ngrok.io",
    "trycloudflare.com",
    "duckdns.org",
    "no-ip.org",
    "ddns.net",
    "myshopify.com",
    "tumblr.com",
    "neocities.org",
    "eu.org",
    "000webhostapp.com",
    "rf.gd",
    "epizy.com",
    "infinityfreeapp.com",
    "surge.sh",
    "carrd.co",
    "webflow.io",
    "deno.dev",
    "jimdofree.com",
    "pythonanywhere.com"
])

export function isPublicSuffixHost(host: string): boolean {
    return REGISTRY_SUFFIX.test(host) || SHARED_HOSTING_SUFFIXES.has(host)
}

// The name one owner controls: the last two labels, or three under a registry or shared-hosting suffix
// (a.example.co.uk is example.co.uk, a.my-site.github.io is my-site.github.io). Every suffix screened above
// is two labels long. The list is short on purpose: tenants of a free host missing from it count as one site
// for the per-site auto-add caps, and the global hourly auto-add cap still bounds what any of them can add.
export function registrableDomain(host: string): string {
    const labels = host.toLowerCase().replace(/\.$/, "").split(".")
    if (labels.length <= 2) return labels.join(".")
    return labels.slice(isPublicSuffixHost(labels.slice(-2).join(".")) ? -3 : -2).join(".")
}

function parsePublicHost(host: string): URL | undefined {
    if (!HOST_PATTERN.test(host)) return undefined
    try {
        return new URL(`https://${host}`)
    } catch {
        return undefined
    }
}

// A profile regex runs in the background worker over untrusted page HTML, so it must compile and pass
// the same ReDoS screen the profile schema applies, again here because a stored or synced profile
// reaches registration without going through that schema's refinements in every path.
function isSafeRegex(source: string): boolean {
    try {
        void new RegExp(source)
    } catch {
        return false
    }
    return regexComplexityIssue(source) === undefined
}

// A URL template must resolve to a URL on the profile's own origin (a protocol-relative
// `//evil.example/{slug}` or an absolute foreign URL does not), and may use only the placeholders the
// engine actually supplies for that template. It is resolved here with dummy values for exactly
// those, so an unknown placeholder, or one the engine never fills (which would throw at runtime),
// rejects the profile.
function templateStaysOnOrigin(template: string | undefined, origin: URL, scope: InterpolationScope): boolean {
    if (template === undefined) return true
    try {
        return new URL(interpolate(template, scope), origin).origin === origin.origin
    } catch {
        return false
    }
}

// A user-added profile is in scope only when every origin it will read or request is the origin it
// was added from, or its www twin:
//   * `origin` is a bare https origin that passes isAddableUrl and is not itself a public suffix
//   * `id` is the origin's host without "www." (that is how the add flow names a source)
//   * every `domain` is an exact host (no wildcard) that is the origin's host or `www.` + it, and
//     is itself addable (apexTwin also allows the bare host above a www origin: only for a seed row
//     narrowed by arch-sources, whose committed profile listed both)
//   * every `origins` / `imageOrigins` entry is exactly `https://<one of the domains>/*`
//   * every URL template resolves on the origin
// A stored seed row the build can no longer vouch for keeps the id it was seeded under, so it is checked
// with hostDerivedId: false; every other rule still applies.
export function validateProfileScope(
    profile: SiteProfile,
    options: { hostDerivedId?: boolean; apexTwin?: boolean } = {}
): boolean {
    let origin: URL
    try {
        origin = new URL(profile.origin)
    } catch {
        return false
    }
    if (origin.pathname !== "/" || origin.search !== "" || origin.hash !== "") return false
    if (!isAddableUrl(origin)) return false
    const originHost = origin.hostname.toLowerCase()
    const bareHost = originHost.replace(/^www\./, "")
    if (isPublicSuffixHost(originHost) || isPublicSuffixHost(bareHost)) return false
    if (options.hostDerivedId !== false && profile.id !== bareHost) return false

    if (profile.domains.length > MAX_DOMAINS) return false
    const allowedHosts = options.apexTwin ? [bareHost, `www.${bareHost}`] : [originHost, `www.${originHost}`]
    for (const host of profile.domains) {
        if (host.includes("*") || host !== host.toLowerCase()) return false
        const parsed = parsePublicHost(host)
        if (!parsed || !isAddableUrl(parsed)) return false
        if (!allowedHosts.includes(host)) return false
    }

    const allowedPatterns = new Set(profile.domains.map(domain => `https://${domain}/*`))
    const patterns = [...profile.origins, ...(profile.imageOrigins ?? [])]
    if (patterns.length > MAX_DOMAINS * 2) return false
    if (!patterns.every(pattern => allowedPatterns.has(pattern))) return false

    if (profile.numberSource !== undefined && !NUMBER_SOURCES.includes(profile.numberSource)) return false
    if (profile.list?.itemTextPattern !== undefined && !isSafeRegex(profile.list.itemTextPattern)) return false
    if (profile.listSource !== undefined && !LIST_SOURCES.includes(profile.listSource)) return false
    const rendered = profile.list?.renderedSelectors
    if (rendered && !(isSafeSelector(rendered.container) && isSafeSelector(rendered.item))) return false

    const seriesScope = { slug: "probe-slug" }
    return (
        templateStaysOnOrigin(profile.series.urlTemplate, origin, seriesScope) &&
        templateStaysOnOrigin(profile.list?.urlTemplate, origin, seriesScope) &&
        templateStaysOnOrigin(profile.search?.urlTemplate, origin, { query: "probe query" })
    )
}
