import publisher from "./publisher.cjs";

export function createWindowsUpdater(NsisUpdater, policy, policyPath, verifier = publisher) {
    if (!policy?.url || !Array.isArray(policy.publisherName) || !policy.publisherName.length) return null;
    const feed = new URL(policy.url);
    if (policy.provider !== "generic" || feed.protocol !== "https:" || feed.username || feed.password ||
        feed.search || feed.hash || policy.publisherName.some(name => typeof name !== "string" || !name.trim())) {
        throw new Error("桌面更新信任配置无效");
    }
    const publishers = [...policy.publisherName];

    class SignedWindowsUpdater extends NsisUpdater {
        verifySignature(file) {
            return verifier.verifyPublisher(publishers, file);
        }

        // electron-updater 复用缓存时跳过下载验签。显式安装和退出安装均经过这里。
        install(...args) {
            try {
                const version = this.downloadedUpdateHelper?.versionInfo?.version;
                const error = verifier.verifyPublisherBeforeInstall(publishers, this.installerPath, version);
                if (error) {
                    console.warn("[lihuo] 更新安装拒绝：" + error);
                    return false;
                }
            } catch {
                console.warn("[lihuo] 更新安装验签失败");
                return false;
            }
            return super.install(...args);
        }
    }

    const updater = new SignedWindowsUpdater();
    updater.updateConfigPath = policyPath;
    updater.setFeedURL({ provider: "generic", url: feed.href });
    updater.allowDowngrade = false;
    updater.disableWebInstaller = true;
    return updater;
}
