// The weeb.ltd site base. Public, so the production URL is a safe default; VITE_WEEB_SITE_URL
// overrides it for local development against a dev server.
export const SITE_BASE = ((import.meta.env.VITE_WEEB_SITE_URL as string | undefined) ?? "https://weeb.ltd").replace(
    /\/+$/,
    ""
)

// Starts the source id of a site that was detected, not added. Kept here because the account sync needs it too, and
// "chapter-urls" would bring the source engine into it.
export const DETECTED_SOURCE_PREFIX = "detected:"

// Saving chapters for offline reading is off for now (owner, 2026-12-14). Chapters saved before stay readable.
export const OFFLINE_DOWNLOADS_ENABLED: boolean = false
