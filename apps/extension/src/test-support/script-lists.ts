import { expect } from "vitest"
import { rowsOf, type SavedDevice, type Web, type WebPage, type WholeWorker } from "./whole-worker"

// Made-up sites whose pages link only a part of a title's chapters. The rest is in the page's own data, at an address the
// page names, or only on the page once its scripts have run.

export const HOUR = 60 * 60_000
export const DAY = 24 * HOUR

// One shelf holds the titles of two sites: a name that starts with "small-" is on the second one.
const siteOfName = (name: string) => `https://${name.startsWith("small-") ? "small" : "reader"}.example`
export const seriesUrl = (name: string) => `${siteOfName(name)}/manga/${name}`
export const chapterUrl = (name: string, n: number) => `${seriesUrl(name)}/chapter-${n}`

export type Rest = "data" | "address" | "page" | "nowhere"
export type Shown = {
    out: number
    linked: number
    rest?: Rest
    // The status the named address answers with instead of the list.
    answers?: number
    // Whatever else the page holds.
    script?: string
    // More pages below the title, by the rest of their address.
    more?: Record<string, WebPage>
}
export type Shelf = Record<string, Shown>

export const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i)
export const linksOf = (name: string, numbers: number[]) =>
    numbers.map(n => ({ href: chapterUrl(name, n), text: `Chapter ${n}` })).reverse()
const linksTo = (name: string, to: number) => linksOf(name, range(1, to))
export const inData = (name: string, numbers: number[]) =>
    `<script>window.chapters=${JSON.stringify(linksOf(name, numbers).map(({ href }) => href)).replaceAll("/", "\\/")}</script>`
export const namesAddress = (name: string) => `<div data-list="/manga/${name}/ajax/chapters"></div>`

const BOT_CHECK: WebPage = { title: "Just a moment...", links: [], status: 403 }

// Serves the titles of a shelf and writes down every address asked for. While `site.isGuarded` every title page is a bot
// check, and while `site.isSlow` an opened one stays empty. `site.isBad` says which requests to the addresses of lists
// are answered with an error, by their number since `site.requests` was last set to 0.
export function siteOf(shelf: Shelf) {
    const asked: string[] = []
    const site = {
        isGuarded: false,
        isSlow: false,
        requests: 0,
        isBad: (() => false) as (request: number) => boolean
    }
    const web: Web = {
        page: url => {
            asked.push(url)
            const [, name = "", rest = ""] = /\/manga\/([a-z0-9-]+)\/?(.*)$/.exec(url) ?? []
            const shown = shelf[name]
            if (!shown) return undefined
            if (rest.startsWith("chapter-")) return { title: `${name} ${rest}`, links: [], reader: true }
            if (site.isGuarded) return BOT_CHECK
            if (rest && shown.more?.[rest]) return shown.more[rest]
            if (rest) {
                site.requests += 1
                if (shown.answers || site.isBad(site.requests))
                    return { title: "", links: [], status: shown.answers ?? 500 }
                return shown.rest === "address" ? { title: "", links: linksTo(name, shown.out) } : undefined
            }
            const script =
                shown.rest === "data"
                    ? inData(name, range(1, shown.out))
                    : shown.rest === "address"
                      ? namesAddress(name)
                      : ""
            return { title: name, links: linksTo(name, shown.linked), script: script + (shown.script ?? "") }
        },
        rendered: url => {
            if (site.isGuarded) return BOT_CHECK
            if (site.isSlow) return undefined
            const name = url.split("/").at(-1)!
            const { rest, out, linked, script = "" } = shelf[name]!
            return { title: name, links: linksTo(name, rest === "page" ? out : linked), script }
        }
    }
    return { web, asked, site }
}

export type Title = {
    id: string
    sourceId: string
    sourceMangaId: string
    latestChapterNumber?: number
    listBaselinePending?: boolean
    onHold?: boolean
}
export const latestOf = (device: SavedDevice) =>
    Object.fromEntries(
        rowsOf<Title>(device, "manga").map(title => [title.sourceMangaId, title.latestChapterNumber] as const)
    )
export const tierOf = (device: SavedDevice) =>
    rowsOf<{ profile: { listSource?: string } }>(device, "archProfiles")[0]?.profile.listSource ?? "fetch"

export async function addedFrom(worker: WholeWorker, name: string, n: number): Promise<void> {
    await worker.visit(chapterUrl(name, n))
    expect(await worker.add(chapterUrl(name, n))).toMatchObject({ ok: true })
}

// The library with more titles like one it holds, as a reader has who follows many on the same site.
export function withTitlesLike(device: SavedDevice, name: string, more: string[]): SavedDevice {
    const copy = structuredClone(device)
    for (const { stores } of copy.databases) {
        for (const store of stores) {
            const own = store.rows.filter(row => JSON.stringify(row).includes(name))
            if (store.name === "archProfiles") continue
            for (const next of more) store.rows.push(...JSON.parse(JSON.stringify(own).replaceAll(name, next)))
        }
    }
    return copy
}
