import { flatten } from "../../core/one-line"

export type Redactor = {
    // A text of the program: a word that looks like a site or a key is taken out of it.
    line: (text: unknown) => string
    // A title stays as it is, but for a site's address or name, an email address or a key in it.
    title: (text: unknown) => string
}

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
// None of them inside a longer word.
const anyOf = (words: Iterable<string>, least: number) => {
    const known = [...new Set(words)].filter(word => word.length >= least).sort((a, b) => b.length - a.length)
    if (known.length === 0) return undefined
    return new RegExp(`(?<![\\p{L}\\p{N}])(?:${known.map(escaped).join("|")})(?![\\p{L}\\p{N}])`, "giu")
}

// `sources`: the label of each known source id. `sites`: hosts, and names a site gave itself or got from the reader.
// `secrets`: keys, account ids and user names.
export function redactor({
    sources,
    sites,
    secrets
}: {
    sources: ReadonlyMap<string, string>
    sites: Iterable<string>
    secrets: Iterable<string>
}): Redactor {
    const byId = new Map([...sources].map(([id, label]) => [id.toLowerCase(), label]))
    const ids = anyOf(sources.keys(), 1)
    const known = [...sites]
    const names = anyOf(
        known.filter(name => /[\s.]/.test(name)),
        4
    )
    // A site called "Reader" is only meant where it stands apart at the end: "Moon - Reader".
    const words = known.filter(name => name.length > 2 && !/[\s.]/.test(name)).map(escaped)
    const signed = words.length > 0 ? new RegExp(`([-|~\\u2013\\u2014]\\s*)(?:${words.join("|")})$`, "iu") : undefined
    const hidden = anyOf(secrets, 3)
    const cleaned = (text: string) => {
        let out = flatten(text)
        if (hidden) out = out.replace(hidden, "[hidden]")
        out = out
            .replace(/\b[a-z][a-z\d+.-]*:\/\/\S+/gi, "[address]")
            .replace(/\bwww\.\S+/gi, "[address]")
            .replace(/[^\s@"'<>()]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu, "[email]")
            .replace(/(?:\b[a-z]:|\\)\\[^"'|]*/gi, "[folder]")
            .replace(/(?<![\w/])\/(?:home|users|mnt|media|volumes|var|tmp|private)\/[^"'|]*/gi, "[folder]")
        if (signed) out = out.replace(signed, "$1[site]")
        return names ? out.replace(names, "[site]") : out
    }
    const keys = (text: string, least: number) =>
        text.replace(new RegExp(`[\\w-]{${least},}`, "g"), word =>
            /\d/.test(word) && /[a-z]/i.test(word) ? "[hidden]" : word
        )
    return {
        line: raw => {
            const bare = flatten(raw).replace(/[^\s"'(),]+:(?:manga|chapter):[^\s"'(),]+/g, "[title]")
            const text = ids ? bare.replace(ids, id => byId.get(id.toLowerCase()) ?? "[site]") : bare
            return keys(
                cleaned(text)
                    .replace(/\b(?:set-)?cookie\b\s*[:=].*$/gi, "[hidden]")
                    .replace(/\bbearer\s+\S+/gi, "[hidden]")
                    .replace(
                        /\b(?:authorization|token|session(?:[-_]?id)?|sid|api[-_]?key|password|secret)\b\s*[:=]\s*\S+/gi,
                        "[hidden]"
                    )
                    // Lower case only: "Dr.Stone" is a title.
                    .replace(
                        /\b[a-z\d](?:[a-z\d-]*[a-z\d])?(?:\.[a-z\d](?:[a-z\d-]*[a-z\d])?)*\.[a-z]{2,}\b/g,
                        "[site]"
                    ),
                16
            )
        },
        title: raw => {
            const text = keys(cleaned(String(raw)), 24).trim()
            return text.length > 80 ? `${text.slice(0, 79).trimEnd()}...` : text
        }
    }
}
