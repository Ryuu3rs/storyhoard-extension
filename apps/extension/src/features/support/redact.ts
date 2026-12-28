import { flatten } from "../../core/one-line"
import { hostForms, hostWords } from "./host-names"

export type Redactor = {
    // A text of the program: a word that looks like a site or a key is taken out of it.
    line: (text: unknown) => string
    // A title stays as it is, but for a site's address or name, an email address or a key in it.
    title: (text: unknown) => string
}

// More than any real title or message has. What is longer is cut between two words, so no half of an address is left.
const MOST_READ = 2000
const LONGEST_LINE = 300
const LONGEST_TITLE = 80

const readable = (raw: unknown) => {
    const whole = String(raw)
    const text = flatten(whole.slice(0, MOST_READ))
    return whole.length > MOST_READ ? text.replace(/\S*$/, "") : text
}
const cut = (text: string, most: number) =>
    text.length > most
        ? `${text
              .slice(0, most - 1)
              .replace(/[\ud800-\udbff]$/, "")
              .trimEnd()}...`
        : text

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
    const known = [...sites].map(flatten)
    const names = anyOf(known.filter(name => /[\s.:]/.test(name)).flatMap(hostForms), 4)
    // A site called "Reader" is only meant where it stands apart: "Moon - Reader", "Reader | Moon", "Moon (Reader)".
    // A page may write the name in its address in two words: "Manga Corner" of "mangacorner.example".
    const words = [
        ...known.filter(name => name.length > 1 && !/[\s.:]/.test(name)).map(escaped),
        ...known.flatMap(hostWords).map(word => [...word].map(escaped).join("[\\s_-]?"))
    ].sort((a, b) => b.length - a.length)
    const anyWord = `(?:${[...new Set(words)].join("|")})`
    const line = "[-|~\\u2013\\u2014]"
    const isAfter = `(?:[-|~(\\[\\u2013\\u2014]\\s*|\\b(?:at|on|from)\\s+)`
    const signed = new RegExp(`(${isAfter})${anyWord}(?=\\s*(?:$|[)\\],|~])|\\s+${line})`, "giu")
    const opening = new RegExp(`(^|: )${anyWord}(?=\\s+${line}\\s|\\s*\\|)`, "giu")
    const hidden = anyOf(secrets, 3)
    const cleaned = (text: string) => {
        let out = text
        if (hidden) out = out.replace(hidden, "[hidden]")
        out = out
            .replace(/\b[a-z][a-z\d+.-]{0,20}:\/\/\S+/gi, "[address]")
            .replace(/\bwww\.\S+/gi, "[address]")
            .replace(/[^\s@"'<>()]{1,64}@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu, "[email]")
            .replace(/(?:\b[a-z]:|\\)\\[^"'|]*/gi, "[folder]")
            .replace(/(?<![\w/])\/(?:home|users|mnt|media|volumes|var|tmp|private)\/[^"'|]*/gi, "[folder]")
        // Whole addresses first, as the word in one can be known by itself too.
        if (names) out = out.replace(names, "[site]")
        return words.length > 0 ? out.replace(signed, "$1[site]").replace(opening, "$1[site]") : out
    }
    const keys = (text: string, least: number) =>
        text.replace(new RegExp(`[\\w-]{${least},}`, "g"), word =>
            /\d/.test(word) && /[a-z]/i.test(word) ? "[hidden]" : word
        )
    return {
        line: raw => {
            const read = readable(raw).replace(/[^\s"'(),]+:(?:manga|chapter):[^\s"'(),]+/g, "[title]")
            const text = ids ? read.replace(ids, id => byId.get(id.toLowerCase()) ?? "[site]") : read
            const clean = keys(
                cleaned(text)
                    .replace(/\b(?:set-)?cookie\b\s*[:=].*$/gi, "[hidden]")
                    .replace(/\bbearer\s+\S+/gi, "[hidden]")
                    .replace(
                        /\b(?:authorization|token|session(?:[-_]?id)?|sid|api[-_]?key|password|secret)\b\s*[:=]\s*\S+/gi,
                        "[hidden]"
                    )
                    .replace(/(?<![\d.])\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?(?![\d.])/g, "[site]")
                    // Lower case only: "Dr.Stone" is a title.
                    .replace(
                        /\b[a-z\d](?:[a-z\d-]*[a-z\d])?(?:\.[a-z\d](?:[a-z\d-]*[a-z\d])?)*\.[a-z]{2,}\b/g,
                        "[site]"
                    ),
                16
            )
            return cut(clean, LONGEST_LINE)
        },
        title: raw => cut(keys(cleaned(readable(raw)), 24).trim(), LONGEST_TITLE)
    }
}
