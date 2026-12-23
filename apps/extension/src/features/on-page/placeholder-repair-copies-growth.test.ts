import "fake-indexeddb/auto"
import { describe, expect, it } from "vitest"
import { cpuMs } from "../../test-support/cpu-time"
import { db } from "../../core/db/database"
import { findChapterCopies } from "../../core/repositories/library"

async function seed(n: number) {
    await db.chapters.clear()
    const rows = []
    for (let i = 0; i < n; i += 1) {
        rows.push({
            id: `c${i}`,
            mangaId: `m${i % 50}`,
            sourceId: "s",
            title: `Chapter ${i}`,
            url: `https://host0.example/title/t${i % 50}/chapter-${i}`,
            sortKey: i
        })
    }
    await db.chapters.bulkPut(rows)
}

describe("finding chapter copies as the site's chapters grow", () => {
    it("does not read every chapter on the site", async () => {
        for (const n of [1000, 2000, 4000, 8000]) {
            await seed(n)
            const started = cpuMs()
            const copies = await findChapterCopies(["https://www.host0.example/title/t1/chapter-1/"])
            const ms = Math.round(cpuMs() - started)
            process.stderr.write(`[copies] n=${n} findChapterCopies=${ms}ms\n`)
            expect(copies.get("https://host0.example/title/t1/chapter-1")).toEqual(["c1"])
            expect(ms).toBeLessThan(500)
        }
    }, 120000)
})
