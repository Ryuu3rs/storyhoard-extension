// The weeb.ltd site base. Public, so the production URL is a safe default; VITE_WEEB_SITE_URL
// overrides it for local development against a dev server.
export const SITE_BASE = ((import.meta.env.VITE_WEEB_SITE_URL as string | undefined) ?? "https://weeb.ltd").replace(
    /\/+$/,
    ""
)
