import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"

// What style.css makes of a notice's row at a page width: which parts stand on the first line, and how wide its text
// is. Worked out as a browser does it for these rows, from the declarations that hold there.

const css = readFileSync(new URL("../entrypoints/app/style.css", import.meta.url), "utf8").replace(
    /\/\*[\s\S]*?\*\//g,
    ""
)

type Rule = { selectors: string[]; declarations: [string, string][] }
function rulesAt(width: number): Rule[] {
    const holds = (condition: string) =>
        [...condition.matchAll(/\((max|min)-width: (\d+)px\)/g)].length > 0 &&
        [...condition.matchAll(/\((max|min)-width: (\d+)px\)/g)].every(([, side, px]) =>
            side === "max" ? width <= Number(px) : width >= Number(px)
        )
    const rules: Rule[] = []
    const block = /([^{}]+)\{([^{}]*)\}/g
    const read = (text: string) => {
        for (const [, selectors, body] of text.matchAll(block)) {
            rules.push({
                selectors: selectors!.split(",").map(selector => selector.trim()),
                declarations: body!
                    .split(";")
                    .map(line => line.split(/:([\s\S]*)/).map(part => part.trim()))
                    .filter(parts => parts.length > 1) as [string, string][]
            })
        }
    }
    for (const [, media, inner, plain] of css.matchAll(
        /@media([^{]+)\{((?:[^{}]+\{[^{}]*\})*)\s*\}|([^@{}]+\{[^{}]*\})/g
    )) {
        if (plain) read(plain)
        else if (holds(media!)) read(inner!)
    }
    return rules
}

function styleAt(width: number, ...names: string[]): Record<string, string> {
    const style: Record<string, string> = {}
    for (const { selectors, declarations } of rulesAt(width)) {
        if (!selectors.some(selector => names.includes(selector))) continue
        for (const [property, value] of declarations) {
            style[property] = value
            if (property !== "flex") continue
            const [grow, shrink = "1", basis = "0"] = value.split(" ")
            Object.assign(style, { "flex-grow": grow, "flex-shrink": shrink, "flex-basis": basis })
        }
    }
    return style
}

const PAGE_MARGINS = 28
const px = (value = "0") => Number.parseFloat(value)
// The text wants far more than a line; a button is as wide as its words.
const WORDS = 900

function layout(width: number, row: string, text: string[], buttons: { names: string[]; width: number }[]) {
    const box = styleAt(width, row)
    const sides = px(box["padding"]!.split(" ")[1] ?? box["padding"])
    const inner = width - PAGE_MARGINS - 2 * sides
    const gap = px(box["gap"])
    const sizeOf = (names: string[], content: number) => {
        const { "flex-basis": basis = "auto" } = styleAt(width, ...names)
        return basis === "auto" ? content : basis.endsWith("%") ? (inner * px(basis)) / 100 : px(basis)
    }
    const beside: number[] = []
    let line = sizeOf(text, WORDS)
    for (const button of buttons) {
        const size = Math.max(sizeOf(button.names, button.width), button.width)
        if (box["flex-wrap"] === "wrap" && line + gap + size > inner) break
        line += gap + size
        beside.push(button.width)
    }
    return { inner, text: inner - beside.reduce((sum, button) => sum + gap + button, 0), beside: beside.length }
}

const NOTICES = [
    [
        "the offer to restore an empty library",
        ".restore-banner",
        [".restore-banner span", ".restore-banner > span"],
        [
            { names: [], width: 130 },
            { names: [], width: 70 }
        ]
    ],
    [
        "the sites to turn back on",
        ".announce",
        [".announce-body"],
        [{ names: [".announce-actions"], width: 75 + 8 + 55 }]
    ]
] as const

describe.each(NOTICES)("%s", (_name, row, text, buttons) => {
    const at = (width: number) =>
        layout(
            width,
            row,
            [...text],
            buttons.map(({ names, width }) => ({ names: [...names], width }))
        )

    it("has its text over the whole width at 360 px, with the buttons under it", () => {
        const { inner, text, beside } = at(360)
        expect({ text, beside }).toEqual({ text: inner, beside: 0 })
        expect(inner).toBeGreaterThan(290)
    })

    it("has its buttons beside the text on a wide page", () => {
        expect(at(1280).beside).toBe(buttons.length)
    })
})

it("gives the name of a title that could not be updated a line of its own at 360 px", () => {
    const beside = [
        { names: [], width: 170 },
        { names: [".fixit-row-actions"], width: 190 }
    ]
    const row = (width: number) => layout(width, ".fixit-row", [".fixit-title", ".fixit-row > .fixit-title"], beside)
    expect(row(360)).toEqual({ inner: 332, text: 332, beside: 0 })
    expect(row(1280).beside).toBe(2)
})

it("keeps the close button of an announcement beside its text at 360 px", () => {
    const close = [{ names: [".announce-dismiss"], width: 26 }]
    expect(layout(360, ".announce", [".announce-body"], close).beside).toBe(1)
})
