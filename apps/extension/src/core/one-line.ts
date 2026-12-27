// Text of any origin on one line of a log that is pasted elsewhere.

const ZWJ = 0x200d
// C1 controls that move to a new line but aren't matched by JS \s: NEL, IND, RI. Mapped
// to a space so a title using them as a separator doesn't get its words glued together.
const LINE_MOVE_C1 = new Set([0x84, 0x85, 0x8d])

// Strip whole Unicode categories rather than hand-picked ranges, so sibling characters
// in the same class can't slip through the way earlier range-by-range attempts kept
// missing (ZWJ vs other zero-widths, one C1 control vs its siblings, one bidi mark vs
// the tag block). Cc = controls (ESC and friends - terminal forgery), Cf = format
// (bidi overrides that reorder text, invisible tag characters that smuggle hidden
// payloads, zero-width spaces), Cs = lone surrogates (invalid UTF-16 that corrupts the
// clipboard). ZWJ is the one Cf kept: it joins emoji sequences and can't forge or hide
// the log's structural markers. Emoji variation selectors (Mn) and skin-tone modifiers
// (So) are outside these categories and survive untouched.
const STRIP_CATEGORY = /\p{Cc}|\p{Cf}|\p{Cs}/u
// Characters that render with no visible advance width, used to decide the "(untitled)"
// fallback: whitespace, format/ignorable characters (Hangul fillers, remaining joiners),
// and ZWJ. A field made only of these shows blank and must get the placeholder.
const INVISIBLE = /\p{White_Space}|\p{Default_Ignorable_Code_Point}/u

export function flatten(s: unknown): string {
    let out = ""
    for (const ch of String(s)) {
        const code = ch.codePointAt(0) ?? 0
        if (LINE_MOVE_C1.has(code)) {
            out += " "
            continue
        }
        // Whitespace (incl. tab/newline/CR and exotic spaces) is kept for the \s+ collapse
        // below, which turns it into a single ordinary space - preserving word boundaries.
        if (/\s/u.test(ch)) {
            out += ch
            continue
        }
        if (code === ZWJ) {
            out += ch
            continue
        }
        if (STRIP_CATEGORY.test(ch)) continue
        out += ch
    }
    return out.replace(/\s+/g, " ").trim()
}

function isVisuallyEmpty(s: string): boolean {
    for (const ch of s) {
        if ((ch.codePointAt(0) ?? 0) === ZWJ) continue
        if (INVISIBLE.test(ch)) continue
        return false
    }
    return true
}

export function orPlaceholder(s: string, placeholder: string): string {
    return isVisuallyEmpty(s) ? placeholder : s
}
