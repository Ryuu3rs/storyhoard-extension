// Hosts that are a registry or a shared-hosting suffix, not one site: whoever controls a name under them is
// unrelated to whoever controls the suffix. A conservative screen, not a full public suffix list: country
// second-level registries (co.uk, com.au, ...) by shape, the other common ones and the common shared-hosting
// suffixes by name. A site hosted AT a name under one (my-site.github.io) is fine.
const REGISTRY_SUFFIX = /^(?:ac|co|com|ed|edu|go|gov|gob|id|ltd|me|mil|ne|net|nom|or|org|plc|sch)\.[a-z]{2}$/
const BLOGSPOT_SUFFIX = /^blogspot\.(?:(?:co|com)\.)?[a-z]{2,3}$/
const NAMED_REGISTRY_SUFFIXES = new Set([
    "web.id",
    "my.id",
    "biz.id",
    "gr.jp",
    "lg.jp",
    "ad.jp",
    "in.th",
    "idv.tw",
    "game.tw",
    "club.tw",
    "re.kr",
    "pe.kr",
    "gen.in",
    "firm.in",
    "ind.in",
    "web.tr",
    "gen.tr",
    "info.tr",
    "name.tr",
    "biz.tr",
    "tv.tr",
    "info.vn",
    "biz.vn",
    "name.vn",
    "pro.vn",
    "blog.br",
    "art.br",
    "app.br",
    "dev.br",
    "tv.br",
    "info.pl",
    "in.ua",
    "kiev.ua",
    "pp.ua",
    "msk.ru",
    "spb.ru",
    "pp.ru",
    "asso.fr",
    "web.za",
    "gen.nz",
    "geek.nz"
])
const SHARED_HOSTING_SUFFIXES = new Set([
    "github.io",
    "gitlab.io",
    "bitbucket.io",
    "codeberg.page",
    "pages.dev",
    "workers.dev",
    "r2.dev",
    "cloudflarestorage.com",
    "vercel.app",
    "netlify.app",
    "herokuapp.com",
    "wordpress.com",
    "wixsite.com",
    "weebly.com",
    "web.app",
    "firebaseapp.com",
    "appspot.com",
    "run.app",
    "googleusercontent.com",
    "onrender.com",
    "railway.app",
    "fly.dev",
    "glitch.me",
    "repl.co",
    "replit.app",
    "azurewebsites.net",
    "azureedge.net",
    "cloudfront.net",
    "amazonaws.com",
    "b-cdn.net",
    "digitaloceanspaces.com",
    "ondigitalocean.app",
    "backblazeb2.com",
    "supabase.co",
    "ngrok.io",
    "ngrok.app",
    "ngrok-free.app",
    "trycloudflare.com",
    "duckdns.org",
    "no-ip.org",
    "ddns.net",
    "myshopify.com",
    "tumblr.com",
    "neocities.org",
    "altervista.org",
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

const isSharedHosting = (suffix: string): boolean => SHARED_HOSTING_SUFFIXES.has(suffix) || BLOGSPOT_SUFFIX.test(suffix)

export function isPublicSuffixHost(host: string): boolean {
    return REGISTRY_SUFFIX.test(host) || NAMED_REGISTRY_SUFFIXES.has(host) || isSharedHosting(host)
}

function suffixOf(labels: readonly string[], matches: (suffix: string) => boolean): string | undefined {
    return [labels.slice(-3).join("."), labels.slice(-2).join(".")].find(matches)
}

const labelsOf = (host: string): string[] => host.toLowerCase().replace(/\.$/, "").split(".")

// The name one owner controls: the last two labels, or one more than a registry or shared-hosting suffix
// (a.example.co.uk is example.co.uk, a.my-site.github.io is my-site.github.io). The lists are short on purpose:
// tenants of a free host missing from them count as one site.
export function registrableDomain(host: string): string {
    const labels = labelsOf(host)
    const suffix = suffixOf(labels, isPublicSuffixHost)
    return labels.slice(-(suffix ? suffix.split(".").length + 1 : 2)).join(".")
}

// Whether a host belongs to the owner of `siteHost`: the same registrable domain. Under a shared host a tenant can
// be several labels deep (bucket.region.host.com), so there only the site's own host and names under it count.
export function isOnSameSite(host: string, siteHost: string): boolean {
    const own = labelsOf(siteHost)
    const base = suffixOf(own, isSharedHosting) ? own.join(".").replace(/^www\./, "") : registrableDomain(siteHost)
    if (!base.includes(".") || isPublicSuffixHost(base)) return false
    const name = host.toLowerCase()
    return name === base || name.endsWith(`.${base}`)
}
