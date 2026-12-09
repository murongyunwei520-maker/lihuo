// Only for an <img> source. Preserve local media handles and image data URLs.
export function imagePreviewUrl(value: string | null | undefined): string | undefined {
    if (!value) return undefined;
    let url: URL;
    try {
        url = new URL(value, document.baseURI);
    } catch {
        return undefined;
    }
    if (url.href.startsWith("https://") || url.href.startsWith("http://")) return url.href;
    if (url.href.startsWith("blob:") && url.origin === location.origin) return url.href;
    if (/^data:image\/[a-z0-9.+-]+[;,]/i.test(url.href)) return url.href;
    return undefined;
}
