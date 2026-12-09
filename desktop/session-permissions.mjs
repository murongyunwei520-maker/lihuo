export function hardenSession(targetSession, getMainContents, origin) {
    // 画布需要写剪贴板与全屏；摄像头/麦克风/通知等一律不给，避免拿到未使用的权限。
    const allowed = new Set(["clipboard-sanitized-write", "clipboard-read", "fullscreen"]);
    function trustedDocument(contents, permission, details) {
        return Boolean(contents && !contents.isDestroyed() && contents === getMainContents()
            && allowed.has(permission) && details.isMainFrame && contents.mainFrame.origin === origin
            && details.requestingUrl?.startsWith(origin + "/")
            && (permission !== "clipboard-read" || contents.isFocused()));
    }
    targetSession.setPermissionRequestHandler((contents, permission, callback, details) => {
        callback(trustedDocument(contents, permission, details));
    });
    targetSession.setPermissionCheckHandler((contents, permission, requestingOrigin, details) =>
        trustedDocument(contents, permission, details) && URL.canParse(requestingOrigin)
        && new URL(requestingOrigin).origin === origin);
}
