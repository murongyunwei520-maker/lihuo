(() => {
    function showFailure() {
        const root = document.getElementById("root");
        if (!root || root.childElementCount) return;
        const message = document.createElement("p");
        message.setAttribute("role", "alert");
        message.textContent = "页面启动失败，请刷新页面后重试。";
        root.appendChild(message);
    }
    window.addEventListener("error", event => {
        if (event.target === window || ["SCRIPT", "LINK"].includes(event.target?.tagName)) showFailure();
    }, true);
    window.addEventListener("unhandledrejection", showFailure);
})();
