import { readFileSync, readdirSync, statSync } from "node:fs"
import { join, relative } from "node:path"
import { describe, expect, it } from "vitest"

// Every write to the titles table reports a change event (see title-events.side-by-side.test.ts for what each
// one reports). This scans the source so a new write cannot skip it: each write must sit inside the call of
// trackTitles / trackAllTitles / trackTitleWrites / afterCommit, or in a private helper whose every call in
// its file is tracked.

const SRC = join(__dirname, "..")
const WRITE =
    /\bdb\.manga\.(put|update|bulkPut|bulkAdd|add|delete|bulkDelete|clear)\(|table\("manga"\)\.(put|update|delete|bulkPut)\(|\bdb\.manga\s*\.(where|filter)\([^\n]*?\.(modify|delete)\(/
const TRACKER = /\b(trackTitles|trackAllTitles|trackTitleWrites|trackAllTitleWrites|afterCommit)\s*$/
// Schema upgrades run while the database opens, before any page or listener exists.
const UNTRACKED = new Set(["database.ts:AmrDatabase"])

function sourceFiles(dir: string): string[] {
    return readdirSync(dir).flatMap(name => {
        const path = join(dir, name)
        if (statSync(path).isDirectory()) return sourceFiles(path)
        return name.endsWith(".ts") && !name.endsWith(".test.ts") && !name.endsWith(".d.ts") ? [path] : []
    })
}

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

// Whether position `at` is inside the parentheses of a tracked call.
function insideTrackedCall(code: string, at: number): boolean {
    const open: boolean[] = []
    for (let i = 0; i < at; i++) {
        if (code[i] === "(") open.push(TRACKER.test(code.slice(Math.max(0, i - 40), i)))
        else if (code[i] === ")") open.pop()
    }
    return open.includes(true)
}

// For each match of `pattern` in `body`, whether it sits inside a tracked call.
function sites(body: string, pattern: RegExp): boolean[] {
    const code = codeOnly(body)
    return [...body.matchAll(new RegExp(pattern.source, "g"))].map(match => insideTrackedCall(code, match.index))
}

function untrackedWriters(): string[] {
    const problems: string[] = []
    for (const file of sourceFiles(SRC)) {
        const text = readFileSync(file, "utf8")
        if (!WRITE.test(text)) continue
        const rel = relative(SRC, file).replace(/\\/g, "/")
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
                callers.every(caller => sites(caller.body, call).every(Boolean) || covered(caller, next))
            )
        }
        for (const chunk of all) {
            if (UNTRACKED.has(`${rel}:${chunk.name}`)) continue
            const loose = sites(chunk.body, WRITE).some(tracked => !tracked)
            if (loose && !covered(chunk, new Set())) problems.push(`${rel}: ${chunk.name}`)
        }
    }
    return problems
}

describe("title writes report change events", () => {
    it("runs every titles-table write through a tracked write", () => {
        expect(untrackedWriters()).toEqual([])
    })

    it("tells a tracked write from a loose one", () => {
        const tracked = 'await trackTitles([id], () => db.manga.update(id, { note: "a (b" }))'
        const loose = "await trackTitles([id], () => load())\nawait db.manga.update(id, patch)"
        expect(sites(tracked, WRITE)).toEqual([true])
        expect(sites(loose, WRITE)).toEqual([false])
    })

    it("finds the writes it checks", () => {
        const writers = chunks(readFileSync(join(SRC, "database.ts"), "utf8")).filter(chunk => WRITE.test(chunk.body))
        expect(writers.map(chunk => chunk.name)).toEqual(
            expect.arrayContaining(["updateManga", "saveProgressRows", "rekeyRows", "AmrDatabase"])
        )
    })
})
