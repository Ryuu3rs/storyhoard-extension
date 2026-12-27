import { FORM_WORDS } from "./address-shape"

// One label of a host as a page writes it, "bücher" for "xn--bcher-kva" (RFC 3492).
function readable(label: string): string {
    if (!label.startsWith("xn--")) return label
    const cut = label.lastIndexOf("-")
    const out = cut > 3 ? [...label.slice(4, cut)] : []
    let [at, code, bias, weight] = [0, 128, 72, 0]
    const digits = label.slice(cut + 1)
    for (let place = 0; place < digits.length; ) {
        const before = at
        weight = 1
        for (let k = 36; ; k += 36) {
            const char = digits.charCodeAt(place++)
            const digit = char >= 97 && char <= 122 ? char - 97 : char >= 48 && char <= 57 ? char - 22 : NaN
            if (Number.isNaN(digit)) return label
            at += digit * weight
            const least = Math.min(26, Math.max(1, k - bias))
            if (digit < least) break
            weight *= 36 - least
        }
        const size = out.length + 1
        let delta = Math.floor((at - before) / (before === 0 ? 700 : 2))
        delta += Math.floor(delta / size)
        let turns = 0
        for (; delta > 455; turns += 36) delta = Math.floor(delta / 35)
        bias = turns + Math.floor((36 * delta) / (delta + 38))
        code += Math.floor(at / size)
        at %= size
        if (code > 0x10ffff) return label
        out.splice(at++, 0, String.fromCodePoint(code))
    }
    return out.join("")
}

const isHost = (site: string) => /^[^\s.:]+(?:\.[^\s.:]+)*\.(?!\d+$)[^\s.:]{2,}$/.test(site)

// Every way a page may write a known host: with and without its first parts, and in its own letters.
export function hostForms(site: string): string[] {
    if (!isHost(site)) return [site]
    const parts = site.split(".")
    return [parts, parts.map(readable)].flatMap(labels =>
        labels.slice(0, -1).map((_, first) => labels.slice(first).join("."))
    )
}

// The words in a host that can be the name of its site: "mangacorner" of "beta.mangacorner.example".
export function hostWords(site: string): string[] {
    if (!isHost(site)) return []
    return site
        .split(".")
        .slice(0, -1)
        .map(label => readable(label).replace(/-/g, ""))
        .filter(word => (word.length > 3 || /[^\x00-\x7f]/.test(word)) && !FORM_WORDS.has(word))
}
