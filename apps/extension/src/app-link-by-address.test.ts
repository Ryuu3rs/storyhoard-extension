import { afterEach, expect, it, vi } from "vitest"
import { openApp, titleRow, wait } from "./test-support/mounted-app"
import { press } from "./test-support/mounted-page"

afterEach(() => void vi.useRealTimers())

const NONE = async () => ({ ok: true, data: [] })
const LINKED = async () => ({ ok: true, data: true })

it.each([
    ["HTTPS://other.example/manga/a", "https://other.example/manga/a"],
    ["Http://other.example/manga/a", "http://other.example/manga/a"],
    ["other.example/manga/a", "https://other.example/manga/a"],
    ["https://other.example/manga/Https://a", "https://other.example/manga/Https://a"]
])("a title is linked to the address the reader typed: %s", async (typed, sent) => {
    const page = await openApp({
        rows: [titleRow("a")],
        answers: { "manga:search": NONE, "library:link-url": LINKED }
    })
    press(page.target.querySelector<HTMLElement>('button[aria-label="Library tools"]')!)
    await wait(0)
    await page.click("Find better sources")
    await page.goTo("Data")
    await page.click("Find on other sources")
    await wait(1_000)
    await page.type(".link-url-input", typed)
    page.target.querySelector(".link-url-form")!.dispatchEvent(new Event("submit"))
    await wait(0)
    expect(page.sent.filter(({ type }) => type === "library:link-url")).toEqual([
        { type: "library:link-url", mangaId: titleRow("a").id, mangaUrl: sent }
    ])
})
