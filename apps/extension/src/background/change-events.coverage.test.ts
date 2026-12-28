import { readFileSync, readdirSync, statSync } from "node:fs"
import { join, relative } from "node:path"
import { describe, expect, it } from "vitest"

// Every write to a store a library page or a core view reads reports a change event (see title-events.side-by-side.test.ts for
// what each one reports). This scans the source so a new write cannot skip it: each write must sit inside the
// call of a tracker that names its store, or in a private helper whose every call in its file does. A title
// write is named by trackTitles / trackAllTitles themselves; any other store by its name as a string in the call
// (trackTitles(ids, write, ["chapters"]), trackKeys("progress", ...), record({ table: "historyEvents" })).

const SRC = join(__dirname, "..")
const STORES = [
    "manga",
    "sourceLinks",
    "chapters",
    "progress",
    "historyEvents",
    "pageBookmarks",
    "downloads",
    "covers",
    "workOverrides",
    "sourcePrefs",
    "versions",
    "archProfiles"
]

function writePattern(store: string): RegExp {
    return new RegExp(
        `\\b(db|tx)\\.${store}\\.(put|update|bulkPut|bulkAdd|add|delete|bulkDelete|clear|bulkUpdate)\\(` +
            `|table\\("${store}"\\)\\.(put|update|delete|bulkPut|bulkAdd|add|clear|bulkDelete)\\(` +
            `|\\bdb\\.${store}\\s*\\.(where|filter|toCollection)\\([^\\n]*?\\.(modify|delete)\\(`
    )
}

const WRITE = writePattern("manga")
const TRACKER = /\b(trackTitles|trackAllTitles|trackKeys|trackStores|afterCommit)\s*$/
// The trackers that watch the titles table themselves.
const TITLE_TRACKER = /\b(trackTitles|trackAllTitles)\s*$/
// The lists of stores that are handed to a title tracker by name, and what is in them.
const CHAPTER_STORES = ["chapters", "progress", "historyEvents", "downloads", "pageBookmarks"]
const STORE_LISTS: [RegExp, string[]][] = [
    [/\bTITLE_STORES\b/, ["sourceLinks", ...CHAPTER_STORES, "covers"]],
    [/\bCHAPTER_STORES\b/, CHAPTER_STORES]
]
// Schema upgrades run while the database opens, before any page or listener exists.
const UNTRACKED = new Set(["core/db/database.ts:AmrDatabase"])

function sourceFiles(dir: string, kind = /\.ts$/): string[] {
    return readdirSync(dir).flatMap(name => {
        const path = join(dir, name)
        // The tools of the tests fill the database as they like; no shipped file uses them (tested below).
        if (statSync(path).isDirectory()) return name === "test-support" ? [] : sourceFiles(path, kind)
        return kind.test(name) && !name.endsWith(".test.ts") && !name.endsWith(".d.ts") ? [path] : []
    })
}

// Read once, before any test starts, so no test spends its own time limit reading the source tree.
const SOURCES = sourceFiles(SRC).map(file => ({
    rel: relative(SRC, file).replace(/\\/g, "/"),
    text: readFileSync(file, "utf8")
}))

type Chunk = { name: string; exported: boolean; body: string }

// Splits a file into its top-level declarations (anything that starts at column 0).
function chunks(text: string): Chunk[] {
    const header = /^(export\s+)?(?:async\s+)?(?:function\s+(\w+)|const\s+(\w+)|class\s+(\w+))/gm
    const starts = [...text.matchAll(header)]
    return starts.map((match, index) => ({
        name: match[2] ?? match[3] ?? match[4] ?? "",
        exported: Boolean(match[1]),
        body: text.slice(match.index, index + 1 < starts.length ? starts[index + 1]!.index : text.length)
    }))
}

// The code with strings and line comments blanked out, so their brackets do not count.
function codeOnly(text: string): string {
    const blank = (match: string) => " ".repeat(match.length)
    return text
        .replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/g, blank)
        .replace(/\/\/[^\n]*/g, blank)
}

function closingParen(code: string, open: number): number {
    let depth = 0
    for (let i = open; i < code.length; i++) {
        if (code[i] === "(") depth++
        else if (code[i] === ")" && --depth === 0) return i
    }
    return code.length
}

// Whether a tracker call opening at `open` watches `store`.
function namesStore(raw: string, code: string, open: number, store: string): boolean {
    const before = code.slice(Math.max(0, open - 40), open)
    if (store === "manga") return TITLE_TRACKER.test(before) || /\bafterCommit\s*$/.test(before)
    const call = raw.slice(open, closingParen(code, open) + 1)
    if (TITLE_TRACKER.test(before) && STORE_LISTS.some(([name, stores]) => name.test(call) && stores.includes(store))) {
        return true
    }
    return call.includes(`"${store}"`)
}

// Whether position `at` is inside the parentheses of a tracked call that watches `store`.
function insideTrackedCall(raw: string, code: string, at: number, store: string): boolean {
    const open: number[] = []
    for (let i = 0; i < at; i++) {
        if (code[i] === "(") open.push(i)
        else if (code[i] === ")") open.pop()
    }
    return open.some(i => TRACKER.test(code.slice(Math.max(0, i - 40), i)) && namesStore(raw, code, i, store))
}

// For each match of `pattern` in `body`, whether it sits inside a call that tracks `store`.
function sites(body: string, pattern: RegExp, store = "manga"): boolean[] {
    const code = codeOnly(body)
    return [...body.matchAll(new RegExp(pattern.source, "g"))].map(match =>
        insideTrackedCall(body, code, match.index, store)
    )
}

function untrackedWriters(store: string): string[] {
    const write = writePattern(store)
    const problems: string[] = []
    for (const { rel, text } of SOURCES) {
        if (!write.test(text)) continue
        const all = chunks(text)
        // A private helper is covered when every call to it in its file is inside a tracked call or inside
        // another covered helper.
        const covered = (chunk: Chunk, seen: ReadonlySet<Chunk>): boolean => {
            if (chunk.exported || seen.has(chunk)) return false
            const call = new RegExp(`\\b${chunk.name}\\(`)
            const callers = all.filter(other => other !== chunk && call.test(other.body))
            const next = new Set([...seen, chunk])
            return (
                callers.length > 0 &&
                callers.every(caller => sites(caller.body, call, store).every(Boolean) || covered(caller, next))
            )
        }
        for (const chunk of all) {
            if (UNTRACKED.has(`${rel}:${chunk.name}`)) continue
            // A helper handed the caller's record function reports its own writes.
            if (new RegExp(`record\\(\\{\\s*table: "${store}"`).test(chunk.body)) continue
            const loose = sites(chunk.body, write, store).some(tracked => !tracked)
            if (loose && !covered(chunk, new Set())) problems.push(`${rel}: ${chunk.name}`)
        }
    }
    return problems
}

describe("writes report change events", () => {
    for (const store of STORES) {
        it(`runs every ${store} write through a tracker that names it`, () => {
            expect(untrackedWriters(store)).toEqual([])
        })
    }

    it("leaves out nothing that ships: only tests use the tools of the tests", () => {
        const shipped = [SRC, join(SRC, "..", "entrypoints")].flatMap(dir => sourceFiles(dir, /\.(ts|svelte)$/))
        expect(shipped.filter(file => file.endsWith(".svelte")).length).toBeGreaterThan(20)
        expect(shipped.length).toBeGreaterThan(SOURCES.length)
        const using = shipped.filter(file => /["'][^"'\n]*\/test-support\//.test(readFileSync(file, "utf8")))
        expect(using).toEqual([])
    })

    it("needs the tracker to name the store it writes", () => {
        const chapters = writePattern("chapters")
        const named = 'await trackTitles([id], () => db.chapters.put(row), ["chapters"])'
        const unnamed = "await trackTitles([id], () => db.chapters.put(row))"
        expect(sites(named, chapters, "chapters")).toEqual([true])
        expect(sites(unnamed, chapters, "chapters")).toEqual([false])
        expect(
            sites("await trackTitles([id], () => db.chapters.put(row), TITLE_STORES)", chapters, "chapters")
        ).toEqual([true])
    })

    it("tells a tracked write from a loose one", () => {
        const tracked = 'await trackTitles([id], () => db.manga.update(id, { note: "a (b" }))'
        const loose = "await trackTitles([id], () => load())\nawait db.manga.update(id, patch)"
        expect(sites(tracked, WRITE)).toEqual([true])
        expect(sites(loose, WRITE)).toEqual([false])
    })

    it("finds the writes it checks", () => {
        const writers = ["core/db/database.ts", "core/repositories/progress.ts", "core/repositories/library.ts"]
            .flatMap(file => chunks(readFileSync(join(SRC, file), "utf8")))
            .filter(chunk => WRITE.test(chunk.body))
        expect(writers.map(chunk => chunk.name)).toEqual(
            expect.arrayContaining(["setMangaNote", "saveProgressRows", "rekeyRows", "AmrDatabase"])
        )
    })
})
