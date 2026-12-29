import { ANCHOR, chapterUrl, HARBOR, idOn, nameOf, publishes, seriesUrl } from "./sync-lab.js"

// The sync bugs that needed the account to keep the time of every value and the reason of every removal
// (ECO_SYNC_RULES_2). Each scenario is played in every order that matters. `play` does what the readers do and answers
// the titles the whole library must hold afterwards, on every device and on the account; `syncs` is the order in which
// the devices sync once it is done.

const FIRST = ["ABC", "ACB", "BAC", "BCA", "CAB", "CBA"]
const A_OR_B = ["ABC", "BAC"]
const across = (first, second) => first.flatMap(a => second.map(b => ({ ...a, ...b })))
const syncs = orders => orders.map(order => ({ syncs: order }))

const numbers = (mangaId, lastReadChapterNumber) => ({ type: "library:numbers", mangaId, lastReadChapterNumber })
const rate = (mangaId, rating) => ({ type: "library:rate", mangaId, rating })
const note = (mangaId, text) => ({ type: "library:note", mangaId, note: text })
const tags = (mangaId, ...categories) => ({ type: "library:categories", mangaId, categories })
const remove = mangaId => ({ type: "library:remove", mangaId })
const merge = (primaryId, ...loserIds) => ({ type: "library:merge", primaryId, loserIds })
const relink = (mangaId, site, slug) => ({ type: "library:relink", mangaId, url: chapterUrl(site, slug, 1) })

const add = (device, slug, site = HARBOR) => device.act({ type: "library:add-series", url: seriesUrl(site, slug) })

// A library file as the device would write it now, holding these titles only.
async function fileWith(device, ...titles) {
    const envelope = await device.send({ type: "data:export" })
    const empty = Object.fromEntries(Object.entries(envelope.data).map(([k, v]) => [k, Array.isArray(v) ? [] : v]))
    return { ...envelope, data: { ...empty, manga: titles } }
}
const importFile = (device, envelope) => device.act({ type: "data:import", envelope })
async function undoImport(device) {
    const points = (await device.send({ type: "data:backup:list" })).filter(point => point.reason === "pre-import")
    const last = points.reduce((a, b) => (b.createdAt > a.createdAt ? b : a))
    await device.act({ type: "data:backup:restore", id: last.id })
}
const titleRow = (site, slug, extra = {}) => ({
    id: idOn(site, slug),
    title: nameOf(slug),
    normalizedTitle: nameOf(slug).toLowerCase(),
    sourceId: site,
    sourceMangaId: slug,
    sourceUrl: seriesUrl(site, slug),
    mangaUrl: seriesUrl(site, slug),
    authors: [],
    status: "ongoing",
    addedAt: Date.now(),
    updatedAt: Date.now(),
    ...extra
})

export const scenarios = {
    // --- WEEB-77 --------------------------------------------------------------------------------
    "WEEB-77-merge": {
        says: "C read P to 60, B removed P, A merged another title into it: P stays, read to 60",
        orders: syncs(FIRST),
        async play({ A, B, C, slug, sync }) {
            const [p, l] = [slug("tide"), slug("lantern")]
            const [P, L] = [idOn(HARBOR, p), idOn(HARBOR, l)]
            await add(A, p)
            await add(A, l)
            await A.act(numbers(P, 5))
            await A.act(numbers(L, 7))
            await A.act(rate(L, 4))
            await sync(A, B, C)
            await C.act(numbers(P, 60))
            await B.act(remove(P))
            await A.act(merge(P, L))
            return { [P]: { lastRead: 60, rating: 4 } }
        }
    },
    "WEEB-77-relink": {
        says: "C read P to 60, B removed P, A linked another title to P's page: P stays, read to 60",
        orders: syncs(FIRST),
        async play({ A, B, C, slug, sync }) {
            const [p, l] = [slug("tide"), slug("lantern")]
            const [P, L] = [idOn(ANCHOR, p), idOn(HARBOR, l)]
            await add(A, p, ANCHOR)
            await add(A, l)
            await A.act(numbers(P, 5))
            await A.act(numbers(L, 7))
            await A.act(rate(L, 4))
            await sync(A, B, C)
            await C.act(numbers(P, 60))
            await B.act(remove(P))
            await A.act(relink(L, ANCHOR, p))
            return { [P]: { lastRead: 60, rating: 4 } }
        }
    },
    "WEEB-77-rating": {
        says: "C read P to 60, B removed P, A rated it after that: P stays with the rating and C's reading",
        orders: syncs(FIRST),
        async play({ A, B, C, slug, sync }) {
            const p = slug("tide")
            const P = idOn(HARBOR, p)
            await add(A, p)
            await A.act(numbers(P, 5))
            await sync(A, B, C)
            await C.act(numbers(P, 60))
            await B.act(remove(P))
            await A.act(rate(P, 5))
            return { [P]: { lastRead: 60, rating: 5 } }
        }
    },

    // --- WEEB-142 -------------------------------------------------------------------------------
    "WEEB-142": {
        says: "a removal on B and a chapter read on A: the later of the two stands",
        orders: across(across(syncs(A_OR_B), [{ how: "page opened" }, { how: "marked read" }]), [
            { last: "read" },
            { last: "removed" }
        ]),
        async play({ A, B, C, slug, sync }, { how, last }) {
            const x = slug("tide")
            const X = idOn(HARBOR, x)
            publishes(x, 12)
            await add(A, x)
            await A.act(numbers(X, 2))
            await sync(A, B, C)
            const read = () => (how === "page opened" ? A.reads(X, HARBOR, x, 9) : A.act(numbers(X, 9)))
            const gone = () => B.act(remove(X))
            for (const act of last === "read" ? [gone, read] : [read, gone]) await act()
            return last === "read" ? { [X]: { lastRead: 9 } } : {}
        }
    },

    // --- WEEB-82 --------------------------------------------------------------------------------
    "WEEB-82": {
        says: "one series sent under its catalog id by A and its site's id by B at the same moment is one title",
        orders: across([{ held: "A" }, { held: "B" }], syncs(["ABC", "BCA", "CAB"])),
        async play({ A, B, C, slug, sync, anilistId, during }, { held }) {
            const s = slug("tide")
            const [SITE, CATALOG] = [idOn(HARBOR, s), `anilist:manga:${anilistId}`]
            await importFile(B, await fileWith(B, titleRow(HARBOR, s, { anilistId, lastReadChapterNumber: 4 })))
            await B.act(note(SITE, "from B"))
            await A.act({ type: "library:quick-add", anilistId, title: nameOf(s), mode: "planning" })
            await A.act(numbers(CATALOG, 6))
            await A.act(rate(CATALOG, 5))
            await A.act(note(CATALOG, "from A"))
            // The one that is held has pulled already, so it cannot know of the other's title when both arrive.
            const [slow, quick] = held === "A" ? [A, B] : [B, A]
            await during(slow, () => sync(quick))
            await sync(C)
            const own = (await C.list()).filter(row => row.anilistId === anilistId)
            if (own.length === 0) throw new Error("C did not get the title")
            await C.act(numbers(own[0].id, 9))
            return { [SITE]: { lastRead: 9, rating: 5, notes: "from A\n\nfrom B", sourceId: HARBOR } }
        }
    },

    // --- WEEB-83 --------------------------------------------------------------------------------
    "WEEB-83": {
        says: "the site A picked for a title stands when B has the title without having heard of it, and C signs in after",
        orders: across(across(syncs(A_OR_B), [{ onB: "from the catalog" }, { onB: "on a site from a file" }]), [
            { told: "A synced before" },
            { told: "A did not sync" }
        ]),
        async play({ A, B, C, slug, sync, signOut, signIn, anilistId, settle }, { onB, told, syncs: order }) {
            const s = slug("tide")
            const CATALOG = `anilist:manga:${anilistId}`
            await signOut(C)
            const quickAdd = { type: "library:quick-add", anilistId, title: nameOf(s), mode: "planning" }
            await A.act(quickAdd)
            await A.act({
                type: "title:source-change",
                mangaId: CATALOG,
                sourceId: HARBOR,
                sourceMangaId: s,
                mangaUrl: seriesUrl(HARBOR, s)
            })
            if (told === "A synced before") await sync(A)
            if (onB === "from the catalog") await B.act(quickAdd)
            else await importFile(B, await fileWith(B, { ...titleRow(ANCHOR, s, { anilistId }), id: CATALOG }))
            await settle(order.replace("C", ""))
            await signIn(C)
            const picked = { sourceId: HARBOR, mangaUrl: seriesUrl(HARBOR, s) }
            // B goes on reading where it has its chapters; it must not take the others there.
            const own = { sourceId: ANCHOR, mangaUrl: seriesUrl(ANCHOR, s) }
            return { [CATALOG]: { ...picked, on: onB === "from the catalog" ? {} : { B: own } } }
        }
    },

    // --- WEEB-85 --------------------------------------------------------------------------------
    // Open: a value that a file or restore point gives back has no time, so a clear made after it does not take it away
    // again. An old value comes back on every device, and nothing is lost. The last three show that as it is today.
    "WEEB-85-first-push": {
        says: "the answer to A's first push of a title is lost and B clears its rating: it stays cleared",
        orders: syncs(A_OR_B),
        async play({ A, B, slug, sync, losesAnswer }) {
            const x = slug("tide")
            const X = idOn(HARBOR, x)
            await add(A, x)
            await A.act(rate(X, 4))
            await losesAnswer(A)
            await sync(B)
            await B.act(rate(X, 0))
            await sync(B)
            return { [X]: { rating: null } }
        }
    },
    "WEEB-85-patch": {
        says: "the answer to A's rating is lost and B rates after it: B's rating stands",
        orders: syncs(A_OR_B),
        async play({ A, B, C, slug, sync, losesAnswer }) {
            const x = slug("tide")
            const X = idOn(HARBOR, x)
            await add(A, x)
            await A.act(rate(X, 3))
            await sync(A, B, C)
            await A.act(rate(X, 4))
            await losesAnswer(A)
            await sync(B)
            await B.act(rate(X, 2))
            await sync(B)
            return { [X]: { rating: 2 } }
        }
    },
    "WEEB-85-flag": {
        says: "A put a title on hold offline and took that back, B then put it on hold: it is on hold",
        orders: syncs(A_OR_B),
        async play({ A, B, C, slug, sync, pushFails }) {
            const x = slug("tide")
            const X = idOn(HARBOR, x)
            const hold = onHold => ({ type: "library:hold", mangaId: X, onHold })
            await add(A, x)
            await sync(A, B, C)
            await A.act(hold(true))
            await pushFails(A)
            await A.act(hold(false))
            await B.act(hold(true))
            await sync(B)
            return { [X]: { onHold: true } }
        }
    },
    "WEEB-85-set-back": {
        says: "A sets a rating back to what both had, signed out or after a restore, later than B's: A's stands",
        orders: across(syncs(A_OR_B), [{ when: "signed out" }, { when: "after a restore" }]),
        async play({ A, B, C, slug, sync, signOut, signIn }, { when }) {
            const x = slug("tide")
            const X = idOn(HARBOR, x)
            await add(A, x)
            await A.act(rate(X, 3))
            await sync(A, B, C)
            if (when === "signed out") await signOut(A)
            else await importFile(A, await fileWith(A, titleRow(HARBOR, slug("lantern"))))
            await B.act(rate(X, 5))
            await sync(B)
            if (when === "after a restore") await undoImport(A)
            await A.act(rate(X, 1))
            await A.act(rate(X, 3))
            if (when === "signed out") await signIn(A)
            return { [X]: { rating: 3 } }
        }
    },
    "WEEB-85-old-file": {
        says: "open: a rating B cleared comes back with an older library file on an A that never had the title",
        orders: across(syncs(A_OR_B), [{ knew: "A had the title" }, { knew: "A never had it" }]),
        async play({ A, B, C, slug, sync }, { knew }) {
            const x = slug("tide")
            const X = idOn(HARBOR, x)
            await add(B, x)
            await B.act(rate(X, 4))
            await sync(...(knew === "A had the title" ? [B, A, C] : [B, C]))
            const file = await B.send({ type: "data:export" })
            await B.act(rate(X, 0))
            await sync(B)
            await importFile(A, file)
            return { [X]: { rating: knew === "A had the title" ? null : 4 } }
        }
    },
    "WEEB-85-after-import": {
        says: "open: a rating A gives after importing an older file stays, and the note B cleared comes back with the file",
        orders: syncs(A_OR_B),
        async play({ A, B, C, slug, sync }) {
            const x = slug("tide")
            const X = idOn(HARBOR, x)
            await add(B, x)
            await B.act(rate(X, 4))
            await B.act(note(X, "old"))
            await sync(B, C)
            const file = await B.send({ type: "data:export" })
            await B.act(rate(X, 0))
            await B.act(note(X, ""))
            await sync(B)
            await importFile(A, file)
            await A.act(rate(X, 5))
            return { [X]: { rating: 5, notes: "old" } }
        }
    },
    "WEEB-85-restored": {
        says: "open: a rating B cleared stays cleared when A restores an older copy, and comes back when A edits the title before it syncs",
        orders: across(syncs(A_OR_B), [{ edits: "nobody edits" }, { edits: "B edits" }, { edits: "both edit" }]),
        async play({ A, B, C, slug, sync }, { edits }) {
            const x = slug("tide")
            const X = idOn(HARBOR, x)
            await add(A, x)
            await A.act(rate(X, 4))
            await sync(A, B, C)
            await importFile(A, await fileWith(A, titleRow(HARBOR, slug("lantern"))))
            await B.act(rate(X, 0))
            await sync(B, A)
            await undoImport(A)
            if (edits === "both edit") await A.act(note(X, "from A"))
            if (edits !== "nobody edits") await B.act({ type: "library:hold", mangaId: X, onHold: true })
            const notes = edits === "both edit" ? "from A" : null
            const rating = edits === "both edit" ? 4 : null
            return { [X]: { rating, notes, onHold: edits === "nobody edits" ? null : true } }
        }
    },

    // --- WEEB-104 -------------------------------------------------------------------------------
    "WEEB-104": {
        says: "A undoes an import that synced: untouched titles go everywhere, the one B rated stays with its rating",
        orders: across(syncs(A_OR_B), [{ first: "B rates" }, { first: "A finds a chapter" }]),
        async play({ A, B, C, slug, sync }, { first }) {
            const [r, u] = [slug("tide"), slug("lantern")]
            const [RATED, UNTOUCHED] = [idOn(HARBOR, r), idOn(HARBOR, u)]
            const row = s => titleRow(HARBOR, s, { latestChapterNumber: 20 })
            await importFile(A, await fileWith(A, row(r), row(u)))
            await sync(A, B, C)
            for (const [device, id] of [
                [A, UNTOUCHED],
                [B, RATED],
                [C, UNTOUCHED]
            ])
                if (!(await device.row(id))) throw new Error(`the import did not reach ${device.name}`)
            publishes(r, 21)
            const acts = [() => B.act(rate(RATED, 3)), () => A.checks(RATED, 21)]
            for (const act of first === "B rates" ? acts : acts.reverse()) await act()
            await sync(A)
            await undoImport(A)
            return { [RATED]: { rating: 3 } }
        }
    },

    // --- WEEB-113 -------------------------------------------------------------------------------
    "WEEB-113": {
        says: "B removes a title, adds it again and types a note, A rates it meanwhile: B's new note and A's rating stay",
        orders: across(syncs(A_OR_B), [{ rated: "before B adds it again" }, { rated: "after B added it again" }]),
        async play({ A, B, C, slug, sync }, { rated }) {
            const x = slug("tide")
            const X = idOn(HARBOR, x)
            await add(A, x)
            await A.act(note(X, "old"))
            await A.act(rate(X, 2))
            await A.act(numbers(X, 4))
            await sync(A, B, C)
            await B.act(remove(X))
            const again = async () => {
                await add(B, x)
                await B.act(note(X, "typed on B"))
            }
            const rates = () => A.act(rate(X, 5))
            for (const act of rated === "before B adds it again" ? [rates, again] : [again, rates]) await act()
            return { [X]: { notes: "typed on B", rating: 5 } }
        }
    },

    // --- WEEB-114 -------------------------------------------------------------------------------
    "WEEB-114": {
        says: "B links a title to another site while A changes it: one title, on the new site, with A's change",
        orders: across(across(syncs(A_OR_B), [{ edit: "check" }, { edit: "rating" }, { edit: "chapter read" }]), [
            { first: "A edits" },
            { first: "B links" }
        ]),
        async play({ A, B, C, slug, sync }, { edit, first }) {
            const x = slug("tide")
            const [X, N] = [idOn(HARBOR, x), idOn(ANCHOR, x)]
            await add(B, x)
            await B.act(note(X, "mine"))
            await B.act(rate(X, 2))
            await B.act(numbers(X, 3))
            await sync(B, A, C)
            publishes(x, 12)
            const edits = {
                check: () => A.checks(X, 12),
                rating: () => A.act(rate(X, 5)),
                "chapter read": () => A.reads(X, HARBOR, x, 9)
            }
            const links = () => B.act(relink(X, ANCHOR, x))
            for (const act of first === "A edits" ? [edits[edit], links] : [links, edits[edit]]) await act()
            const kept = { notes: "mine", rating: edit === "rating" ? 5 : 2, lastRead: edit === "chapter read" ? 9 : 3 }
            return { [N]: { ...kept, sourceId: ANCHOR } }
        }
    },

    // --- WEEB-294 -------------------------------------------------------------------------------
    "WEEB-294": {
        says: "A has a tag it never sent, from a file or before a restore, and B puts on another: both stay",
        orders: across(syncs(A_OR_B), [{ how: "from a file" }, { how: "before a restore" }]),
        async play({ A, B, C, slug, sync }, { how }) {
            const x = slug("tide")
            const X = idOn(HARBOR, x)
            await add(B, x)
            if (how === "from a file") {
                await B.act(tags(X, "new"))
                await sync(B)
                await importFile(A, await fileWith(A, titleRow(HARBOR, x, { categories: ["own"] })))
            } else {
                await sync(B, A, C)
                await A.act(tags(X, "own"))
                await importFile(A, await fileWith(A, titleRow(HARBOR, slug("lantern"))))
                await undoImport(A)
                await B.act(tags(X, "new"))
                await sync(B)
            }
            return { [X]: { categories: ["new", "own"] } }
        }
    }
}
