# Stage 5.4.1 隔离浏览器回归：本地 Vite + Mock Bridge + 临时 Chrome profile。
# 不连接真实 Bridge / 豆包账号，不读取用户当前浏览器资料，不创建真实远端任务。
import asyncio
import json
import os
import subprocess
import tempfile
import time
import urllib.request
from pathlib import Path

from playwright.async_api import async_playwright

ROOT = Path(r"C:\Users\qq308\Desktop\lihuo")
WEB = ROOT / "web"
TEST_DIR = WEB / "test" / "stage5_4_1"
BASE = "http://127.0.0.1:5189/"
MOCK = "http://127.0.0.1:9091"
OUT_DIR = ROOT.parent / "lihuo-baselines" / "stage5_4_1"
OUT_DIR.mkdir(parents=True, exist_ok=True)
LOG = OUT_DIR / "STAGE5_4_1_BROWSER.log"


def log(message):
    line = f"{time.strftime('%Y-%m-%dT%H:%M:%S')} {message}"
    print(line, flush=True)
    with LOG.open("a", encoding="utf-8") as handle:
        handle.write(line + "\n")


def wait_http(url, timeout=60):
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=2) as response:
                if response.status < 500:
                    return True
        except Exception:
            time.sleep(0.4)
    return False


async def main():
    env = os.environ.copy()
    env["VITE_DOUBAO_BRIDGE_URL"] = MOCK
    vite_log = (OUT_DIR / "STAGE5_4_1_VITE.log").open("w", encoding="utf-8")
    mock_log = (OUT_DIR / "STAGE5_4_1_MOCK.log").open("w", encoding="utf-8")
    vite = subprocess.Popen(
        ["npx.cmd", "vite", "--host", "127.0.0.1", "--port", "5189", "--strictPort"],
        cwd=str(WEB), env=env, stdout=vite_log, stderr=subprocess.STDOUT,
    )
    mock = subprocess.Popen(
        ["node", str(TEST_DIR / "mock-bridge.mjs")],
        cwd=str(TEST_DIR), env=env, stdout=mock_log, stderr=subprocess.STDOUT,
    )
    profile = tempfile.mkdtemp(prefix="stage541-chrome-")
    report = {"ok": False, "startedAt": time.strftime("%Y-%m-%dT%H:%M:%S"), "scenarios": [], "stats": None, "ui": {}}
    try:
        if not wait_http(BASE, 90):
            raise RuntimeError("Vite 未启动")
        if not wait_http(MOCK + "/api/health", 30):
            raise RuntimeError("Mock Bridge 未启动")
        with urllib.request.urlopen(MOCK + "/__reset", data=b"{}", timeout=5) as response:
            response.read()
        log("servers ready")

        async with async_playwright() as p:
            context = await p.chromium.launch_persistent_context(
                user_data_dir=profile,
                executable_path=r"C:\Program Files\Google\Chrome\Application\chrome.exe",
                headless=True,
                args=["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
                viewport={"width": 1440, "height": 1100},
            )
            page = context.pages[0] if context.pages else await context.new_page()
            console = []
            page.on("console", lambda msg: console.append({"type": msg.type, "text": msg.text}))
            await page.goto(BASE, wait_until="domcontentloaded", timeout=60000)
            await page.wait_for_timeout(2500)
            seeds = await page.evaluate("""async () => {
                const mod = await import('/test/stage5_4_1/browser-fixture.ts');
                const labels = ['valid', 'invalid', 'identity', 'timeout'];
                const out = {};
                for (const label of labels) out[label] = await mod.seedStage541Project(label);
                return out;
            }""")
            log("seed " + json.dumps(seeds, ensure_ascii=False))
            valid = seeds["valid"]
            await page.goto(
                f"{BASE}drama?project={valid['projectId']}&episode={valid['episodeId']}&step=video&view=video",
                wait_until="domcontentloaded",
                timeout=60000,
            )
            await page.wait_for_timeout(3000)
            await page.wait_for_function(
                """async (id) => {
                    const mod = await import('/src/stores/use-studio-store.ts');
                    return mod.useStudioStore.getState().projects.some((p) => p.id === id);
                }""",
                arg=valid["projectId"],
                timeout=30000,
            )

            js_run = """async ({projectId, episodeId, shotId, key, timeout}) => {
                const [
                    { createStage5VideoTestApi, useStudioTasks },
                    { getMediaBlob },
                    { probeStage5VideoInBrowser },
                    { indexedDbStage5ReservationPort },
                    { getJob },
                    studioMod,
                ] = await Promise.all([
                    import('/src/lib/studio/stage5-video-test-support.ts'),
                    import('/src/services/file-storage.ts'),
                    import('/src/lib/studio/stage5-video-file.ts'),
                    import('/src/lib/studio/stage5-task-reservation.ts'),
                    import('/src/services/api/doubao-bridge.ts'),
                    import('/src/stores/use-studio-store.ts'),
                ]);
                const overrides = {
                    formalGenerationEnabled: true,
                    getRemoteJob: getJob,
                    readVideoBlob: getMediaBlob,
                    probeVideoMetadata: probeStage5VideoInBrowser,
                    reservation: indexedDbStage5ReservationPort,
                };
                if (timeout) {
                    overrides.waitTask = async () => {
                        const error = new Error('视频生成超时，请稍后重试');
                        error.name = 'VideoWaitTimeout';
                        throw error;
                    };
                }
                const api = createStage5VideoTestApi(overrides);
                const waitTask = async () => {
                    for (let i = 0; i < 40; i += 1) {
                        const found = useStudioTasks.getState().tasks.find((item) => item.projectId === projectId);
                        if (found) return found;
                        await new Promise((resolve) => setTimeout(resolve, 200));
                    }
                    return null;
                };
                const first = await api.runShotVideo(projectId, episodeId, shotId, { confirmed: true, idempotencyKey: key });
                const task1 = await waitTask();
                const project = studioMod.useStudioStore.getState().projects.find((item) => item.id === projectId);
                const shot1 = project?.episodes.find((item) => item.id === episodeId)?.shots.find((item) => item.id === shotId);
                let second = null;
                if (timeout) {
                    second = await api.runShotVideo(projectId, episodeId, shotId, { confirmed: true, idempotencyKey: key });
                }
                const task2 = await waitTask();
                return {
                    first,
                    second,
                    task: task1 && {
                        id: task1.id, status: task1.status, submitState: task1.submitState, error: task1.error,
                        outputKey: task1.outputKey, remote: task1.remote ?? null,
                        videoRef: task1.videoRef ?? null, note: task1.note ?? null,
                    },
                    taskAfterSecond: task2 && { id: task2.id, status: task2.status, submitState: task2.submitState },
                    shot: shot1 && {
                        videoRef: shot1.videoRef ?? null,
                        videoStatus: shot1.videoStatus,
                        videoVersions: shot1.videoVersions ?? [],
                        videoError: shot1.videoError ?? null,
                    },
                };
            }"""

            async def run(seed, label, timeout=False):
                key = f"stage541-browser-{label}-1"
                result = await page.evaluate(js_run, {
                    "projectId": seed["projectId"],
                    "episodeId": seed["episodeId"],
                    "shotId": seed["shotId"],
                    "key": key,
                    "timeout": timeout,
                })
                result["label"] = label
                result["key"] = key
                report["scenarios"].append(result)
                log(f"{label} " + json.dumps(result, ensure_ascii=False)[:3000])
                return result

            valid_result = await run(seeds["valid"], "valid")
            invalid_result = await run(seeds["invalid"], "invalid")
            identity_result = await run(seeds["identity"], "identity")
            timeout_result = await run(seeds["timeout"], "timeout", timeout=True)

            # 刷新后同一个幂等键仍必须被占位阻断：远端任务不能因为本地超时或页面重开被重复提交。
            timeout_seed = seeds["timeout"]
            await page.goto(
                f"{BASE}drama?project={timeout_seed['projectId']}&episode={timeout_seed['episodeId']}&step=video&view=video",
                wait_until="domcontentloaded",
                timeout=60000,
            )
            await page.wait_for_timeout(3000)
            await page.wait_for_function(
                """async (id) => {
                    const mod = await import('/src/stores/use-studio-tasks.ts');
                    return mod.useStudioTasks.getState().tasks.some((task) => task.projectId === id && task.status === 'unknown');
                }""",
                arg=timeout_seed["projectId"],
                timeout=30000,
            )
            timeout_reload = await page.evaluate("""async ({projectId, episodeId, shotId, key}) => {
                const [{ createStage5VideoTestApi }, { getMediaBlob }, { probeStage5VideoInBrowser }, { indexedDbStage5ReservationPort }, { getJob }] = await Promise.all([
                    import('/src/lib/studio/stage5-video-test-support.ts'),
                    import('/src/services/file-storage.ts'),
                    import('/src/lib/studio/stage5-video-file.ts'),
                    import('/src/lib/studio/stage5-task-reservation.ts'),
                    import('/src/services/api/doubao-bridge.ts'),
                ]);
                const api = createStage5VideoTestApi({
                    formalGenerationEnabled: true,
                    getRemoteJob: getJob,
                    readVideoBlob: getMediaBlob,
                    probeVideoMetadata: probeStage5VideoInBrowser,
                    reservation: indexedDbStage5ReservationPort,
                    waitTask: async () => {
                        const error = new Error('视频生成超时，请稍后重试');
                        error.name = 'VideoWaitTimeout';
                        throw error;
                    },
                });
                return api.runShotVideo(projectId, episodeId, shotId, { confirmed: true, idempotencyKey: key });
            }""", {
                "projectId": timeout_seed["projectId"],
                "episodeId": timeout_seed["episodeId"],
                "shotId": timeout_seed["shotId"],
                "key": timeout_result["key"],
            })
            report["timeoutAfterReload"] = timeout_reload
            log("timeout-after-reload " + json.dumps(timeout_reload, ensure_ascii=False))

            with urllib.request.urlopen(MOCK + "/__stats", timeout=10) as response:
                report["stats"] = json.loads(response.read().decode("utf-8"))
            log("stats " + json.dumps(report["stats"], ensure_ascii=False))

            # 任务中心 UI：结果无效必须显示专属标签，且不能显示成功。
            invalid = seeds["invalid"]
            await page.goto(
                f"{BASE}drama?project={invalid['projectId']}&episode={invalid['episodeId']}&step=video&view=video",
                wait_until="domcontentloaded",
                timeout=60000,
            )
            await page.wait_for_timeout(3000)
            button = page.get_by_role("button", name="任务中心")
            if await button.count() == 0:
                button = page.get_by_text("任务中心", exact=True)
            if await button.count():
                await button.first.click()
                await page.wait_for_timeout(1200)
            body = await page.locator("body").inner_text()
            report["ui"]["containsResultInvalid"] = "结果无效" in body
            report["ui"]["containsSuccess"] = "已完成" in body
            report["ui"]["taskCenterOpened"] = await page.locator(".ant-drawer, .ant-modal").count() > 0
            await page.screenshot(path=str(OUT_DIR / "STAGE5_4_1_RESULT_INVALID_UI.png"), full_page=True)
            log("ui " + json.dumps(report["ui"], ensure_ascii=False))

            checks = {
                "validSucceeded": valid_result["first"].get("ok") is True
                    and valid_result["task"]["status"] == "succeeded"
                    and bool(valid_result["shot"]["videoRef"])
                    and len(valid_result["shot"]["videoVersions"]) >= 1,
                "invalidRejected": invalid_result["first"].get("ok") is False
                    and invalid_result["task"]["status"] == "result_invalid"
                    and not invalid_result["task"].get("outputKey")
                    and not invalid_result["shot"].get("videoRef")
                    and len(invalid_result["shot"].get("videoVersions") or []) == 0,
                "identityRejected": identity_result["first"].get("ok") is False
                    and identity_result["task"]["status"] == "result_invalid"
                    and not identity_result["task"].get("outputKey")
                    and not identity_result["shot"].get("videoRef"),
                "timeoutUnknownNoDuplicate": timeout_result["first"].get("ok") is False
                    and timeout_result["task"]["status"] == "unknown"
                    and timeout_result["task"]["submitState"] == "submitted"
                    and timeout_result["second"].get("blocked") is True
                    and timeout_reload.get("blocked") is True
                    and report["stats"]["byRequestId"].get(timeout_result["key"]) == 1,
                "uiShowsResultInvalid": report["ui"]["containsResultInvalid"],
            }
            report["checks"] = checks
            report["console"] = console[-80:]
            report["ok"] = all(checks.values())
            report["finishedAt"] = time.strftime("%Y-%m-%dT%H:%M:%S")
            await context.close()
    except Exception as error:
        report["error"] = str(error)
        report["finishedAt"] = time.strftime("%Y-%m-%dT%H:%M:%S")
        log("ERROR " + repr(error))
        raise
    finally:
        mock.terminate()
        vite.terminate()
        try:
            mock.wait(timeout=10)
        except Exception:
            mock.kill()
        try:
            vite.wait(timeout=10)
        except Exception:
            vite.kill()
        vite_log.close()
        mock_log.close()
        (OUT_DIR / "STAGE5_4_1_BROWSER_REPORT.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        log("report " + json.dumps({"ok": report.get("ok"), "checks": report.get("checks")}, ensure_ascii=False))


asyncio.run(main())
