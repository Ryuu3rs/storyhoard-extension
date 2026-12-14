// Whether a host belongs to a site the reader added: the site's own host, its www twin, or a host under it
// (cdn.reader.example for reader.example and www.reader.example). A site added on a subdomain covers only that
// subdomain: which of its parents one owner controls cannot be told from the name.
export function isOnSameSite(host: string, siteHost: string): boolean {
    const base = siteHost.toLowerCase().replace(/^www\.(?=[^.]+\.)/, "")
    const name = host.toLowerCase()
    // A name whose last part is a number is an IP address, which has no hosts under it.
    const isDomain = base.includes(".") && !/\.\d+$/.test(base)
    return name === base || (isDomain && name.endsWith(`.${base}`))
}
