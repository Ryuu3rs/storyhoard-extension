export * from "./challenge"
export * from "./chapter-numbering"
export * from "./errors"
export * from "./html"
export * from "./public-host"
export * from "./page-text"
export * from "./registry"
export * from "./request"
export * from "./sanitize"
export * from "./site-domain"
export * from "./types"

export function matchesSourceDomain(hostname: string, domains: readonly string[]): boolean {
    const normalizedHostname = hostname.toLowerCase().replace(/\.$/, "")

    return domains.some(domain => {
        const normalizedDomain = domain.toLowerCase().replace(/\.$/, "")

        if (normalizedDomain.startsWith("*.")) {
            return normalizedHostname.endsWith(`.${normalizedDomain.slice(2)}`)
        }

        return normalizedHostname === normalizedDomain
    })
}
