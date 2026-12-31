import { expect, it } from "vitest"
import { opened, openApp, titleRow } from "./test-support/mounted-app"

const SERIES = "https://reader.example/manga/a"
const READ = `${SERIES}/chapter-18.2`
const NEXT = `${SERIES}/chapter-19`
const lost = async () => ({ ok: false })

it.each([
    ["the chapter the background found", READ, async () => ({ ok: true, data: { url: NEXT } }), NEXT],
    ["the read chapter when it gives no answer", READ, lost, READ],
    ["the series when nothing else is known", undefined, lost, SERIES]
])("Continue reading opens %s", { timeout: 30_000 }, async (_, read, answer, url) => {
    const row = titleRow("a", {
        sourceUrl: SERIES,
        lastReadChapterNumber: 18.2,
        ...(read ? { lastReadChapterUrl: read } : {})
    })
    const page = await openApp({ rows: [row], answers: { "chapter:resume": answer } })
    await page.openTitle(row.id)
    await page.click("Continue reading")
    expect(opened).toEqual([url])
})
