import { HOST, ORIGIN, libraryEnvelope, startGatedSite } from "./gated-site.js"

// A made-up site that refuses everything the extension asks for by itself, and shows its pages and pictures to a
// reader's tab. Its series have no cover in the library yet; what their pages show differs.

export const NAMED = { slug: "walled-cover", title: "The Lantern Keeper's Oath" }
export const BANNERS = { slug: "walled-banner", title: "Harbor Lights at Dusk" }
export const CHAPTERS = { slug: "walled-chapters", title: "Quiet Baker" }
// Two series of a site that goes from one page to the next by script.
export const SIDE_STORY = { slug: "walled-side", title: "Moss Garden: Side Story" }
export const SCRIPTED = { slug: "walled-moss", title: "Moss Garden" }
const SERIES = [NAMED, BANNERS, CHAPTERS, SIDE_STORY, SCRIPTED]

export const COVER_URL = `${ORIGIN}/images/lantern-400x580.bmp`
export const WIDE_SHARE = "/images/share-1200x630.bmp"
export const firstPageOf = chapter => `/images/quiet-ch${chapter}-page1-760x1080.bmp`

export const SIDE_STORY_SHARE = "/images/moss-side-600x860.bmp"
export const SCRIPTED_SHARE = "/images/moss-600x860.bmp"
// Longer than the extension looks at a page for.
export const PAGE_LOOK_MS = 9000

export const titleId = ({ slug }) => `${HOST}:manga:${slug}`
export const seriesUrl = ({ slug }) => `${ORIGIN}/manga/${slug}`
export const chapterUrl = (series, chapter) => `${seriesUrl(series)}/ch-${chapter}`
export const walledLibrary = () => libraryEnvelope(SERIES)

// A black picture of one bit a pixel.
function bitmap(width, height) {
    const headerBytes = 62
    const file = Buffer.alloc(headerBytes + Math.ceil(width / 32) * 4 * height)
    file.write("BM")
    file.writeUInt32LE(file.length, 2)
    file.writeUInt32LE(headerBytes, 10)
    file.writeUInt32LE(40, 14)
    file.writeInt32LE(width, 18)
    file.writeInt32LE(height, 22)
    file.writeUInt16LE(1, 26)
    file.writeUInt16LE(1, 28)
    file.writeUInt32LE(0xffffff, 58)
    return file
}

const page = (name, share, body) => `<!doctype html><html><head>
<meta property="og:title" content="${name}">${share ? `<meta property="og:image" content="${ORIGIN}${share}">` : ""}
<title>${name}</title></head><body>${body}</body></html>`

const PAGES = {
    [`/manga/${NAMED.slug}`]: page(
        NAMED.title,
        undefined,
        `<img src="/images/logo-300x100.bmp" alt="Gated Demo" width="150">
        <img src="${COVER_URL}" alt="${NAMED.title}" width="200" height="290">`
    ),
    [`/manga/${BANNERS.slug}`]: page(
        BANNERS.title,
        WIDE_SHARE,
        `<img src="/images/logo-300x100.bmp" alt="${BANNERS.title}" width="150">
        <img src="/images/banner-1280x460.bmp" alt="${BANNERS.title}" width="800">`
    ),
    [`/manga/${SIDE_STORY.slug}`]: page(SIDE_STORY.title, SIDE_STORY_SHARE, ""),
    [`/manga/${SCRIPTED.slug}`]: page(SCRIPTED.title, SCRIPTED_SHARE, ""),
    ...Object.fromEntries(
        [1, 2].map(chapter => [
            `/manga/${CHAPTERS.slug}/ch-${chapter}`,
            page(
                `${CHAPTERS.title} Chapter ${chapter}`,
                firstPageOf(chapter),
                `<canvas width="760" height="1080"></canvas>`
            )
        ])
    )
}

export const startWalledSite = () =>
    startGatedSite(({ path, wantedFor, send }) => {
        const size = /-(\d+)x(\d+)\.bmp$/.exec(path)
        if (wantedFor === "image" && size) {
            return send(200, bitmap(Number(size[1]), Number(size[2])), { "content-type": "image/bmp" })
        }
        if (wantedFor === "document" && PAGES[path]) return send(200, PAGES[path])
        return send(403, "<!doctype html><title>Just a moment...</title>Checking your browser")
    })

// What the extension asked for by itself, and what the pages asked for.
export const refusedFor = (site, { slug }) =>
    site.requests.filter(({ path, wantedFor }) => path.startsWith(`/manga/${slug}`) && wantedFor === "empty")
export const loadsOf = (site, path) =>
    site.requests.filter(request => request.path === path && request.wantedFor === "image")
