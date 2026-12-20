// A path an address pattern matches, built from the pattern itself: each run of characters that may repeat takes
// `fill` when fill fits it (the slug, in a series pattern), anything else its shortest form. Optional parts and
// lookarounds are left out, and of several alternatives the first is taken. Undefined when the built path does not
// match the pattern, so a caller only ever sees a real sample. Meant for the plain address patterns profiles carry,
// not for any regex.

type Atom = { text: (count: number) => string | undefined; fits: (value: string) => boolean; zeroWidth?: boolean }

const CANDIDATES = "a1-_.A/"
const MAX_SAMPLE_LENGTH = 2048

function readQuantifier(source: string, at: number): { min: number; max: number; end: number } | undefined {
    const ch = source[at]
    let q: { min: number; max: number; end: number } | undefined
    if (ch === "?") q = { min: 0, max: 1, end: at + 1 }
    else if (ch === "*") q = { min: 0, max: Infinity, end: at + 1 }
    else if (ch === "+") q = { min: 1, max: Infinity, end: at + 1 }
    else if (ch === "{") {
        const m = /^\{(\d+)(,(\d*))?\}/.exec(source.slice(at))
        if (m) {
            const min = Number(m[1])
            const max = m[2] === undefined ? min : m[3] === "" ? Infinity : Number(m[3])
            q = { min, max, end: at + m[0].length }
        }
    }
    if (q && source[q.end] === "?") q.end += 1
    return q
}

function charAtom(matcher: RegExp): Atom {
    const fits = (value: string): boolean => value.length > 0 && [...value].every(c => matcher.test(c))
    const one = [...CANDIDATES].find(c => matcher.test(c))
    return { fits, text: count => (count === 0 ? "" : one === undefined ? undefined : one.repeat(count)) }
}

function literalAtom(text: string): Atom {
    return { fits: value => value === text, text: count => text.repeat(count) }
}

// The index just past the group or class that opens at `at`.
function closing(source: string, at: number): number {
    if (source[at] === "[") {
        let i = at + 1
        while (i < source.length && source[i] !== "]") i += source[i] === "\\" ? 2 : 1
        return i + 1
    }
    let depth = 0
    for (let i = at; i < source.length; i++) {
        const ch = source[i]
        if (ch === "\\") i++
        else if (ch === "[") i = closing(source, i) - 1
        else if (ch === "(") depth++
        else if (ch === ")" && --depth === 0) return i + 1
    }
    return source.length
}

function firstBranch(source: string): string {
    let depth = 0
    for (let i = 0; i < source.length; i++) {
        const ch = source[i]
        if (ch === "\\") i++
        else if (ch === "[") i = closing(source, i) - 1
        else if (ch === "(") depth++
        else if (ch === ")") depth--
        else if (ch === "|" && depth === 0) return source.slice(0, i)
    }
    return source
}

function build(source: string, fill: string): string | undefined {
    const branch = firstBranch(source)
    let out = ""
    let i = 0
    while (i < branch.length) {
        const ch = branch[i]!
        let atom: Atom
        let next: number
        if (ch === "^" || ch === "$") {
            i++
            continue
        }
        if (ch === "\\") {
            const esc = branch[i + 1] ?? ""
            next = i + 2
            if (esc === "b" || esc === "B") atom = { fits: () => false, text: () => "", zeroWidth: true }
            else if (/[dDwWsS]/.test(esc)) atom = charAtom(new RegExp(`\\${esc}`))
            else atom = literalAtom(esc)
        } else if (ch === "[") {
            next = closing(branch, i)
            atom = charAtom(new RegExp(branch.slice(i, next)))
        } else if (ch === ".") {
            next = i + 1
            atom = charAtom(/[^\n]/)
        } else if (ch === "(") {
            next = closing(branch, i)
            const inner = branch.slice(i + 1, next - 1)
            const look = /^\?(?:<?[=!])/.exec(inner)
            if (look) atom = { fits: () => false, text: () => "", zeroWidth: true }
            else {
                const body = inner.replace(/^\?(?::|<[A-Za-z_][A-Za-z0-9_]*>)/, "")
                const built = build(body, fill)
                atom = {
                    fits: () => false,
                    text: count =>
                        count === 0
                            ? ""
                            : built === undefined || built.length * count > MAX_SAMPLE_LENGTH
                              ? undefined
                              : built.repeat(count)
                }
            }
        } else {
            next = i + 1
            atom = literalAtom(ch)
        }
        const q = readQuantifier(branch, next)
        if (q && q.min > MAX_SAMPLE_LENGTH) return undefined
        let piece: string | undefined
        if (atom.zeroWidth) piece = ""
        else if (!q) piece = atom.text(1)
        else if (q.max > 1 && fill.length >= q.min && fill.length <= q.max && atom.fits(fill)) piece = fill
        else piece = atom.text(q.min)
        if (piece === undefined || out.length + piece.length > MAX_SAMPLE_LENGTH) return undefined
        out += piece
        i = q ? q.end : next
    }
    return out
}

export function samplePathOf(pattern: string, fill: string): string | undefined {
    try {
        const sample = build(pattern, fill)
        return sample !== undefined && new RegExp(pattern).test(sample) ? sample : undefined
    } catch {
        return undefined
    }
}
