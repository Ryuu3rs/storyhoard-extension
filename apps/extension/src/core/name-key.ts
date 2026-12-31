import { normalizeTitle } from "@amr/normalize"

// Words a site adds around a title without making it another work: a leading article, and format or
// edition labels. Anything else ("Ragnarok", "2", ":re", "Novel") is treated as a different work.
const LEADING_NOISE = /^the /
const TRAILING_NOISE = /( (official|manga|manhwa|manhua|webtoon|comics?|colou?red|full colou?r|english|eng))+$/

// Accents on Latin, Greek and Cyrillic letters. In other scripts a mark is a vowel sign, a virama or a
// voicing mark (Hindi काला and कल, Japanese が and か are different words), so it stays.
const ACCENTED_LETTER = /([\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}])\p{M}+/gu
// Anything but a letter, a digit or a mark on one, with any marks left hanging on it.
const SEPARATOR = /(?:^\p{M}+|[^\p{L}\p{M}\p{N}]\p{M}*)+/gu

// A name reduced to the letters and digits a site cannot get wrong: "Level-Up" and "Level Up",
// "Reader's" and "Readers", "Pokémon" and "Pokemon" all compare equal.
function computeNameKey(name: string): string {
    return (
        normalizeTitle(name)
            .normalize("NFKD")
            .replace(/['’`]/g, "")
            .replace(ACCENTED_LETTER, "$1")
            // Put back together what the split above took apart (Hangul, kana with a voicing mark).
            .normalize("NFC")
            .replace(SEPARATOR, " ")
            .trim()
            .replace(LEADING_NOISE, "")
            .replace(TRAILING_NOISE, "")
    )
}

// The same names come back on every search, Discover render and library index, so keys are kept; the
// oldest go first once the map is full.
const NAME_KEY_LIMIT = 60_000
const nameKeys = new Map<string, string>()

export function nameKey(name: string): string {
    const known = nameKeys.get(name)
    if (known !== undefined) return known
    const key = computeNameKey(name)
    if (nameKeys.size >= NAME_KEY_LIMIT) nameKeys.delete(nameKeys.keys().next().value!)
    nameKeys.set(name, key)
    return key
}

// Short names match too much in Latin script ("Re", "86"), but two characters is a whole title in
// Chinese, Japanese or Korean.
export function longEnough(key: string): boolean {
    return /[^\p{Script=Latin}\p{N} ]/u.test(key) ? key.length >= 2 : key.length >= 3
}

// The keys to know a library title by, and those to look an offered title up with. Many works share a short other name
// ("SL"), so that alone does not count between two titles AniList tells apart: it is kept under a key of its own.
export function heldNameKeys(held: {
    title: string
    altTitles?: readonly string[] | undefined
    anilistId?: number | undefined
}): string[] {
    const main = nameKey(held.title)
    const others = (held.altTitles ?? []).map(name => {
        const key = nameKey(name)
        return key && key !== main && held.anilistId !== undefined && !longEnough(key) ? `~${key}` : key
    })
    return [main, ...others].filter(key => key !== "")
}

export function offeredNameKeys(
    title: string,
    others: readonly string[] = [],
    anilistId?: number | null | undefined
): string[] {
    const keys = [title, ...others].map(nameKey).filter(key => key !== "")
    const alsoShort = typeof anilistId === "number" ? [nameKey(title)] : keys
    return [...keys, ...alsoShort.map(key => `~${key}`)]
}

// Whether a name is long enough to tie two rows together on its own.
export function isDistinctiveName(name: string): boolean {
    return longEnough(nameKey(name))
}
