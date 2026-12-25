import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { rowsOf, startWorker } from "../test-support/whole-worker"

// The background answers only what something in the same build sends: a request nobody sends is code every reader
// downloads for nothing, and one a page sends that the build left out is a dead button. The development reader page
// (entrypoints/reader, built with VITE_ARCH_TRACK=A only) has requests of its own, which a shipped build goes without.

const EXTENSION = join(__dirname, "../..")
// Folders no shipped build reads, and the file that declares every request.
const NOT_SHIPPED =
    /^(entrypoints[\\/](reader|perf)|src[\\/](dev|lab|test-support))[\\/]|\.(test|fixture)\.|^src[\\/]runtime\.ts$/
// Still answered though no page sends them.
const SENT_BY_TESTS = ["library:relink"] // the sync tests move a title to another site with it
const LAB_ONLY = ["data:seed"]

function sourceFiles(dir: string): string[] {
    return readdirSync(join(EXTENSION, dir), { withFileTypes: true }).flatMap(entry => {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) return sourceFiles(path)
        return /\.(ts|svelte)$/.test(entry.name) ? [path] : []
    })
}

// Every request type written as a value. The key of an object is the name of a handler, not a message; the first
// half of a `? :` choice also has a colon behind it and is one.
function typesWrittenIn(code: string): Set<string> {
    const names = code.matchAll(/((?:^|[{,])\s*)?["'`]([a-z-]+(?::[a-z-]+)+)["'`](\s*:)?/gm)
    return new Set([...names].filter(([, start, , colon]) => start === undefined || !colon).map(match => match[2]!))
}

function typesNamedIn(files: string[]): Set<string> {
    return typesWrittenIn(files.map(file => readFileSync(join(EXTENSION, file), "utf8")).join("\n"))
}

async function requestsOf(track: string) {
    vi.resetModules()
    vi.stubEnv("VITE_ARCH_TRACK", track)
    const [{ RUNTIME_REQUEST_TYPES }, { handlers }] = await Promise.all([import("../runtime"), import("./dispatch")])
    return { known: [...RUNTIME_REQUEST_TYPES] as string[], answered: Object.keys(handlers) }
}

let shipped: Awaited<ReturnType<typeof requestsOf>>
let withReader: Awaited<ReturnType<typeof requestsOf>>
beforeAll(async () => {
    vi.stubGlobal("browser", (await import("wxt/testing")).fakeBrowser)
    shipped = await requestsOf("")
    withReader = await requestsOf("A")
    vi.stubEnv("VITE_ARCH_TRACK", "")
})
afterAll(() => vi.unstubAllEnvs())

describe("reading the requests out of source code", () => {
    it("takes both halves of a choice and leaves out the names of handlers", () => {
        const code = `
            send({ type: all ? "library:clear" : "library:clear-history" })
            const one = { "work:one": () => 1, "work:two": () => 2 }
            const many = {
                "work:three": () => ask("work:four")
            }`
        expect([...typesWrittenIn(code)].sort()).toEqual(["library:clear", "library:clear-history", "work:four"])
    })
})

describe("the requests of a shipped build", () => {
    const files = ["src", "entrypoints"].flatMap(sourceFiles).filter(file => !NOT_SHIPPED.test(file))
    const sent = typesNamedIn(files)

    it("reads the code that ships", () => {
        const read = files.map(file => relative("", file).replaceAll("\\", "/"))
        for (const file of ["entrypoints/app/App.svelte", "entrypoints/popup/App.svelte", "src/background/dispatch.ts"])
            expect(read).toContain(file)
    })

    it("are each sent by a page, a script or the background itself", () => {
        expect(shipped.known.filter(type => !sent.has(type)).sort()).toEqual([...LAB_ONLY, ...SENT_BY_TESTS].sort())
    })

    it("leave out only what no shipped code sends", () => {
        const left = withReader.known.filter(type => !shipped.known.includes(type))
        expect(left).toContain("reader:resolve")
        expect(left.filter(type => sent.has(type))).toEqual([])
    })
})

describe("the development reader page", () => {
    it("has every request it sends answered in its own build", () => {
        const asked = [...typesNamedIn(sourceFiles(join("entrypoints", "reader")))].filter(type =>
            withReader.known.includes(type)
        )
        expect(asked).toEqual(expect.arrayContaining(["reader:resolve", "reader:progress", "bookmark:toggle"]))
        expect(asked.filter(type => !withReader.answered.includes(type))).toEqual([])
    })

    it("is the only thing its own requests are for", () => {
        const asked = typesNamedIn(sourceFiles(join("entrypoints", "reader")))
        const own = withReader.known.filter(type => !shipped.known.includes(type))
        expect(own.filter(type => !asked.has(type))).toEqual([])
        expect(own.filter(type => !withReader.answered.includes(type))).toEqual([])
    })
})

describe("a chapter opened in the built-in reader at another address of it", () => {
    const SERIES = "https://reader.example/manga/quiet-harbor"
    const chapter = (number: number) => ({ href: `${SERIES}/chapter-${number}`, text: `Chapter ${number}` })
    const web = {
        page: (url: string) =>
            url.startsWith(SERIES)
                ? { title: "Quiet Harbor", links: [1, 2, 3, 4, 5].map(chapter), reader: url.includes("/chapter-") }
                : undefined
    }

    it("keeps the address the library has for it", async () => {
        const worker = await startWorker(() => import("../../entrypoints/background"), web)
        await worker.visit(chapter(4).href)
        await worker.add(chapter(4).href)
        const stored = async () => rowsOf(await worker.save(), "chapters") as { url: string }[]
        const before = await stored()
        expect(before.map(row => row.url)).toContain(chapter(4).href)
        const opened = worker.ask({ type: "reader:resolve", url: `${chapter(4).href}/?page=2` })
        await expect(opened).rejects.toThrow("INVALID_REQUEST")
        expect(await stored()).toEqual(before)
    })
})
