import { mount } from "svelte"
import App from "./App.svelte"
import { primeSidebarCollapsed } from "../../src/ui/sidebar-pref"
import { primeStartSection } from "../../src/ui/start-page"
import { loadDiscoverSection } from "./discover-section"
import { loadLibrarySection } from "./library-section"
import "./style.css"

const startSection = primeStartSection().then(async section => {
    if (section === "Discover") await loadDiscoverSection().catch(() => undefined)
    else if (section === "Library") await loadLibrarySection().catch(() => undefined)
})

void Promise.all([primeSidebarCollapsed(), startSection]).then(() =>
    mount(App, {
        target: document.getElementById("app")!
    })
)
