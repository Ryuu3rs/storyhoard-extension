const NUMBERED = /^(.*\/[^/]*\p{L}[^/]*)[-_.]\d+$/u

// Host and path of a series page, written one way. Nothing for an address that says more than that.
export function seriesAddress(url: string | undefined): string | undefined {
    if (!url || !URL.canParse(url)) return undefined
    const { protocol, hostname, pathname, search } = new URL(url)
    if (!/^https?:$/.test(protocol) || search) return undefined
    try {
        return hostname.replace(/^www\./, "") + decodeURIComponent(pathname).replace(/\/+$/, "")
    } catch {
        return undefined
    }
}

// The address a site would have without the number it puts behind the name (/manga/name_142).
export const withoutNumber = (address: string | undefined): string | undefined => NUMBERED.exec(address ?? "")?.[1]

export function isNumberedCopy(url: string | undefined, plainUrl: string | undefined): boolean {
    const plain = withoutNumber(seriesAddress(url))
    return plain !== undefined && plain === seriesAddress(plainUrl)
}
