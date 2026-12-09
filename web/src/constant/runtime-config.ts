// Runtime configuration access layer.
// Priority: window.__RUNTIME_CONFIG__ (injected by the container entrypoint) > build-time VITE_ variables > defaults.
// This supports both configuring the same image with docker run -e and injecting values during custom builds.
//
// Each analytics provider has its own variable; configured providers are enabled independently and all are disabled by default.
// Only GA4 and Baidu are supported. Both accept IDs only, and script URLs are assembled in code without arbitrary scripts or inline JavaScript.

type RuntimeConfig = {
    ANALYTICS_GA4_ID?: string; // GA4 measurement ID (G-XXXX)
    ANALYTICS_BAIDU_ID?: string; // Baidu Analytics site ID
    LIHUO_SERVER_URL?: string; // 业务后端地址；桌面端由本地静态服务动态注入
    LIHUO_DESKTOP_BRIDGE_URL?: string;
};

declare global {
    interface Window {
        __RUNTIME_CONFIG__?: RuntimeConfig;
        lihuoDesktopBridge?: {
            status: () => Promise<DesktopBridgeStatus>;
            retry: () => Promise<DesktopBridgeStatus>;
        };
    }
}

const runtime: RuntimeConfig = (typeof window !== "undefined" && window.__RUNTIME_CONFIG__) || {};

function read(key: keyof RuntimeConfig, buildTime: string | undefined, fallback = ""): string {
    const value = runtime[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof buildTime === "string" && buildTime.trim()) return buildTime.trim();
    return fallback;
}

export const ANALYTICS_GA4_ID = read("ANALYTICS_GA4_ID", import.meta.env?.VITE_ANALYTICS_GA4_ID);
export const ANALYTICS_BAIDU_ID = read("ANALYTICS_BAIDU_ID", import.meta.env?.VITE_ANALYTICS_BAIDU_ID);
export const RUNTIME_LIHUO_SERVER_URL = read("LIHUO_SERVER_URL", import.meta.env?.VITE_LIHUO_SERVER_URL);
export const RUNTIME_DESKTOP_BRIDGE_URL = read("LIHUO_DESKTOP_BRIDGE_URL", undefined);
export type DesktopBridgeStatus = { state: "starting" | "ready" | "error"; message: string };
