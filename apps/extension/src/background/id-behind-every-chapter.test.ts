import { afterEach, describe, expect, it, vi } from "vitest"
import { accountAnswer, FakeAccount } from "../test-support/fake-account"
import { rowsOf, startWorker, type SavedDevice, type Web, type WholeWorker } from "../test-support/whole-worker"

// The real background on a site that puts its own id behind the number of every chapter: "7-5-98105" is chapter 7.5 and
// "7-98104" chapter 7. Each is read under its own number, whichever is opened first.

const ENTRY = () => import("../../entrypoints/background")
const LINK = { type: "account:link", token: "made-up-token" }
const SYNC = { type: "account:sync" }
const CHAPTERS: Record<string, number> = { "6-98103": 6, "7-98104": 7, "7-5-98105": 7.5, "8-98106": 8 }
const ENDINGS = Object.keys(CHAPTERS)
const FORMS = {
    "a word in front": (ending: string) => `https://reader.example/manga/lantern-keeper/chapter-${ending}`,
    "a page file": (ending: string) => `https://reader.example/manga/lantern-keeper/chapter-${ending}.html`
}
type Form = keyof typeof FORMS

const webOf = (form: Form, account?: FakeAccount): Web => ({
    page: url => {
        const links = ENDINGS.map(ending => ({ href: FORMS[form](ending), text: `Chapter ${CHAPTERS[ending]}` }))
        if (url.replace(/\/$/, "").endsWith("/lantern-keeper")) return { title: "Lantern Keeper", links }
        const [ending] = ENDINGS.filter(ending => FORMS[form](ending) === url)
        return ending ? { title: `Lantern Keeper Chapter ${CHAPTERS[ending]}`, links: [], reader: true } : undefined
    },
    ...(account ? { api: (url: URL, init: RequestInit | undefined) => accountAnswer(account, url, init) } : {})
})

const readIn = async (worker: WholeWorker) => {
    const device = await worker.save()
    const rows = new Map(
        rowsOf<{ id: string; sortKey: number; url: string }>(device, "chapters").map(row => [row.id, row])
    )
    return rowsOf<{ chapterId: string; completed: boolean }>(device, "progress")
        .flatMap(mark => (mark.completed ? [rows.get(mark.chapterId)!] : []))
        .map(({ sortKey, url }) => `${sortKey} ${url}`)
        .toSorted()
}
const allRead = (form: Form) => ENDINGS.map(ending => `${CHAPTERS[ending]} ${FORMS[form](ending)}`).toSorted()

let state = 11
const random = () => (state = (state * 1103515245 + 12345) & 0x7fffffff) / 0x80000000
const shuffled = <T>(items: readonly T[]) => items.toSorted(() => random() - 0.5)

afterEach(() => vi.restoreAllMocks())

describe.each(Object.keys(FORMS) as Form[])("a site with an id behind every number and %s", form => {
    it.each([ENDINGS, ENDINGS.toReversed(), shuffled(ENDINGS), shuffled(ENDINGS), shuffled(ENDINGS)])(
        "%s, %s, %s and %s read, then the site is added: all four are read",
        async (...order) => {
            const worker = await startWorker(ENTRY, webOf(form))
            for (const ending of order) await worker.visit(FORMS[form](ending))
            expect(await worker.add(FORMS[form](order[3]!))).toMatchObject({ ok: true })
            await worker.visit(FORMS[form](order[3]!))
            await worker.check()
            expect(await readIn(worker)).toEqual(allRead(form))
        },
        60_000
    )

    it("read half and half on two devices that sync in any order: each keeps what was read there", async () => {
        for (let round = 0; round < 3; round++) {
            const account = new FakeAccount()
            const web = webOf(form, account)
            const devices: (SavedDevice | undefined)[] = [undefined, undefined]
            const on = async (device: number, work: (worker: WholeWorker) => Promise<unknown>) => {
                const worker = await startWorker(ENTRY, web, devices[device])
                await work(worker)
                devices[device] = await worker.save()
                return readIn(worker)
            }
            for (const device of [0, 1]) await on(device, worker => worker.ask(LINK))
            const steps = shuffled([0, 1, 0, 1].flatMap(device => [[device, "sync"] as const]))
            const visits = shuffled(ENDINGS)
            for (const [at, ending] of visits.entries()) {
                await on(at % 2, worker => worker.visit(FORMS[form](ending)))
                const [device] = steps[at]!
                await on(device, worker => worker.ask(SYNC))
            }
            for (const device of [0, 1]) {
                const own = visits.filter((_, at) => at % 2 === device)
                const read = await on(device, async worker => {
                    await worker.visit(FORMS[form](own[0]!))
                    expect(await worker.add(FORMS[form](own[0]!))).toMatchObject({ ok: true })
                    await worker.visit(FORMS[form](own[0]!))
                    await worker.check()
                })
                expect({ visits, read }).toEqual({
                    visits,
                    read: own.map(ending => `${CHAPTERS[ending]} ${FORMS[form](ending)}`).toSorted()
                })
            }
        }
    }, 120_000)
})
