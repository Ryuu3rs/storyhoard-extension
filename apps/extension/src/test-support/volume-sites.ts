import { read, seriesWeb, upTo, type WebSeries } from "./series-web"
import type { Web, WholeWorker } from "./whole-worker"

// Made-up sites with their series in volumes: on some the chapters count from 1 again in every volume, on the others they
// go on. Chapter 3 of volume 2 is 203 here on the first kind, and shown as 3.

const LANTERN = { name: "lantern-keeper", title: "Lantern Keeper" }
const HARBOR = { name: "iron-harbor", title: "Iron Harbor" }

const volumed = ({ name, title }: typeof LANTERN, at: (n: number) => string, out: number[]): WebSeries => ({
    title,
    page: `/manga/${name}`,
    also: [1, 2, 3, 4].map(volume => `/manga/${name}/volume-${volume}`),
    chapter: n => `/manga/${name}/volume-${at(n)}`,
    out
})
// Volumes of eight chapters, the last one with as many as `last` says.
export const countingAgain = (volumes: number, last = 8): WebSeries[] =>
    [LANTERN, HARBOR].map(series => {
        const out = upTo(volumes).flatMap(volume => upTo(volume === volumes ? last : 8).map(n => volume * 100 + n))
        return { ...volumed(series, n => `${Math.floor(n / 100)}/${n % 100}`, out), shown: n => n % 100 }
    })
// Four chapters a volume.
export const goingOn = (last: number): WebSeries[] =>
    [LANTERN, HARBOR].map(series => volumed(series, n => `${Math.ceil(n / 4)}/${n}`, upTo(last)))

export const AGAIN = { seen: "again-seen.example", added: "again-added.example" }
export const ON = "on-seen.example"
export const volumeWeb = (again: () => WebSeries[], on: () => WebSeries[]): Web["page"] => {
    const webs = [...Object.values(AGAIN).map(host => seriesWeb(host, again)), seriesWeb(ON, on)]
    return address => webs.map(page => page(address)).find(Boolean)
}

// What the reader of volumes.json did in 0.35.3.
export async function readInVolumes(worker: WholeWorker): Promise<void> {
    const [again] = countingAgain(3)
    const first = `https://${AGAIN.added}${again!.chapter(101)}`
    await worker.visit(first)
    const answer = await worker.add(first)
    if (answer["ok"] !== true) throw new Error(`${first} was not added: ${JSON.stringify(answer)}`)
    for (const host of Object.values(AGAIN)) await read(worker, host, again!, ...upTo(108, 101).reverse(), 201, 202)
    await read(worker, ON, goingOn(12)[0]!, 2, 5, 6, 7)
}
