import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// The ring exactly as each CoverLoader drew it for itself before the loop was shared.
function oldRing(time: number): string {
    const head = (time * 1.6) % (2 * Math.PI)
    let d = ""
    for (let i = 0; i <= 120; i += 1) {
        const angle = (i / 120) * 2 * Math.PI
        let gap = Math.abs(angle - head)
        gap = Math.min(gap, 2 * Math.PI - gap)
        const bump = Math.exp(-((gap / 0.7) ** 2))
        const r = 26 + 7 * bump * Math.sin(9 * angle - time * 6)
        d += `${i === 0 ? "M" : "L"}${(50 + r * Math.cos(angle)).toFixed(2)} ${(50 + r * Math.sin(angle)).toFixed(2)}`
    }
    return `${d}Z`
}

let queued = new Map<number, FrameRequestCallback>()
let nextId = 1
let requests = 0
let cancels = 0

function runFrame(now: number) {
    const due = [...queued.values()]
    queued = new Map()
    for (const callback of due) callback(now)
}

beforeEach(() => {
    queued = new Map()
    nextId = 1
    requests = 0
    cancels = 0
    vi.resetModules()
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
        requests += 1
        const id = nextId++
        queued.set(id, callback)
        return id
    })
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
        cancels += 1
        queued.delete(id)
    })
    vi.spyOn(performance, "now").mockReturnValue(1000)
})

afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
})

describe("cover loader ring", () => {
    it("draws the same path as before", async () => {
        const { ring, RESTING_RING, RADIUS } = await import("./cover-loader-ring")
        for (const t of [0, 0.6, 1.25, 3.9, 17.3, 120.01]) expect(ring(t)).toBe(oldRing(t))
        expect(RESTING_RING).toBe(oldRing(0.6))
        expect(RADIUS).toBe(26)
    })

    it("schedules one animation frame per frame for any number of loaders", async () => {
        const { followRing } = await import("./cover-loader-ring")
        const seen: string[][] = Array.from({ length: 12 }, () => [])
        const stops = seen.map(paths => followRing(path => paths.push(path)))
        expect(requests).toBe(1)
        expect(queued.size).toBe(1)

        for (let frame = 1; frame <= 5; frame += 1) {
            runFrame(1000 + frame * 16)
            expect(requests).toBe(1 + frame)
            expect(queued.size).toBe(1)
        }
        for (const paths of seen) {
            expect(paths).toEqual([1, 2, 3, 4, 5].map(frame => oldRing((frame * 16) / 1000)))
        }

        for (const stop of stops) stop()
        expect(queued.size).toBe(0)
        expect(cancels).toBe(1)
        runFrame(2000)
        expect(requests).toBe(6)
    })

    it("lets a late loader join the running loop at the current path", async () => {
        const { followRing } = await import("./cover-loader-ring")
        const first: string[] = []
        const stopFirst = followRing(path => first.push(path))
        runFrame(1100)
        const late: string[] = []
        const stopLate = followRing(path => late.push(path))
        expect(requests).toBe(2)
        expect(late).toEqual([oldRing(0.1)])
        runFrame(1200)
        expect(late.at(-1)).toBe(first.at(-1))
        expect(requests).toBe(3)
        stopFirst()
        runFrame(1300)
        expect(late.at(-1)).toBe(oldRing(0.3))
        stopLate()
        expect(queued.size).toBe(0)
    })

    it("stops when the last loader unmounts from inside a frame, and restarts on the next mount", async () => {
        const { followRing } = await import("./cover-loader-ring")
        let stop: () => void = () => {}
        stop = followRing(() => stop())
        runFrame(1016)
        expect(queued.size).toBe(0)
        const paths: string[] = []
        const again = followRing(path => paths.push(path))
        expect(queued.size).toBe(1)
        runFrame(1050)
        expect(paths).toEqual([oldRing(0.05)])
        again()
    })

    it("is the only animation loop the CoverLoader component runs", () => {
        const loader = readFileSync(
            fileURLToPath(new URL("../../entrypoints/app/CoverLoader.svelte", import.meta.url)),
            "utf8"
        )
        expect(loader).toContain("followRing(")
        expect(loader).not.toContain("requestAnimationFrame")
    })
})
