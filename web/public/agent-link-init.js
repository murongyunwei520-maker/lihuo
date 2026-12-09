// The old link is untrusted. Retain only a flag for the migration notice.
(() => {
    function scrub() {
        const url = new URL(location.href);
        const fragment = new URLSearchParams(url.hash.slice(1));
        const keys = ["agentUrl", "agentToken"];
        const queryMatch = keys.some(key => url.searchParams.has(key));
        const hashMatch = keys.some(key => fragment.has(key));
        if (queryMatch || hashMatch) {
            if (queryMatch) keys.forEach(key => url.searchParams.delete(key));
            if (hashMatch) {
                keys.forEach(key => fragment.delete(key));
                url.hash = fragment.toString();
            }
            history.replaceState(history.state, "", url.href);
            document.documentElement.dataset.legacyAgentLink = "1";
            window.dispatchEvent(new Event("movra-legacy-agent-link"));
        }
    }
    scrub();
    window.addEventListener("hashchange", scrub);
    window.addEventListener("popstate", scrub);
    try {
        localStorage.removeItem("canvas-agent-token");
    } catch {
        // A restricted browser profile can deny storage access.
    }
})();
