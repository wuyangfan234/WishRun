#!/usr/bin/env python3
"""Playwright headless Chromium render verification for infinite-code standalone workbench (web/dist/).

Supports two modes:
  1. Connect to an already-running server:
       python3 scripts/a3-screenshot.py --url http://127.0.0.1:47100/ --themes light,dark --out-dir /tmp/ic-ui --report /tmp/ic-ui/report.json
       python3 scripts/a3-screenshot.py http://127.0.0.1:47100/ /tmp/ic-board.png
  2. Spawn a temporary isolated `node main.mjs --no-engine` server automatically:
       python3 scripts/a3-screenshot.py --spawn --themes light,dark --out-dir /tmp/ic-ui --report /tmp/ic-ui/report.json

Verifies light & dark theme rendering, 0 console errors, 0 pageerrors, 0 HTTP >= 400 responses,
and zero legacy-platform text leakage.
Python 3.9 compatible (macOS system python).
"""
import argparse
import glob
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from urllib.request import urlopen

from playwright.sync_api import expect, sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(HERE)
HOME_DIR = os.path.expanduser("~")

FORBIDDEN_TERMS = [
    "ImmersiveToggle",
    "immersive-chrome",
    "隐藏宿主标题栏",
    "全屏切换",
    "Studio 托管",
    "Studio 代理",
    "CLI 原生",
    "session_isolation",
    "HostCapabilities",
    "与宿主的能力自检",
    "/api/" + "stu" + "dio/",
    "/api/hermes/memory",
    "Ek" + "ko ToDo",
    "Ek" + "ko Stu" + "dio",
    "scoped",
]


def chromium_executable():
    env = os.environ.get("INFINITE_CODE_CHROMIUM")
    if env:
        return env
    pattern = os.path.expanduser(
        "~/Library/Caches/ms-playwright/chromium-*/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"
    )
    hits = sorted(glob.glob(pattern))
    return hits[-1] if hits else None


def sanitize_path(p):
    if not p:
        return p
    abs_p = os.path.abspath(p)
    if abs_p.startswith(REPO_ROOT + os.sep):
        return os.path.relpath(abs_p, REPO_ROOT)
    if abs_p.startswith(HOME_DIR + os.sep):
        return "~/" + os.path.relpath(abs_p, HOME_DIR)
    return abs_p


def find_free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def wait_for_server(base_url, timeout_s=15.0):
    deadline = time.time() + timeout_s
    info_url = base_url.rstrip("/") + "/api/system/info"
    while time.time() < deadline:
        try:
            with urlopen(info_url, timeout=1.0) as resp:
                if resp.status == 200:
                    return True
        except Exception:
            time.sleep(0.15)
    raise RuntimeError("Timed out waiting for %s" % info_url)


def check_forbidden(text):
    return [term for term in FORBIDDEN_TERMS if term in text]


def check_workbench_layout(page):
    """Only called on a freshly spawned, disposable instance. No message is sent."""
    page.locator(".ic-canvas-empty").get_by_role("button", name="新建总管话题").click()
    page.set_viewport_size({"width": 1280, "height": 800})
    expect(page.locator(".ic-hero-title")).to_have_text("念起，即行。")
    expect(page.get_by_test_id("workbench-split-handle")).to_be_visible()
    grid = page.get_by_test_id("kanban-grid")
    expect(grid.locator(".ic-kanban-col")).to_have_count(4)
    if not grid.evaluate("el => el.clientWidth > 0 && el.scrollWidth === el.clientWidth"):
        raise AssertionError("Four open lanes must fit the default laptop split")

    # Phone layout: the topic created above stays open, and its chat keeps the bottom tabs.
    page.set_viewport_size({"width": 320, "height": 640})
    expect(page.get_by_test_id("chat-back")).to_be_visible()
    expect(page.get_by_test_id("mobile-tabbar")).to_be_in_viewport(ratio=1)
    expect(page.get_by_test_id("brand-hero-illustration")).to_be_in_viewport(ratio=1)
    # No decision waits on a fresh instance, so a phone shows no approval-inbox-btn. The Wish Desk is in the More sheet.
    page.get_by_test_id("mobile-tab-more").click()
    page.get_by_test_id("more-deck").click()
    expect(page.get_by_test_id("card-deck-stage")).to_be_in_viewport(ratio=1)
    page.get_by_test_id("deck-close-btn").click()
    expect(page.get_by_test_id("card-deck-stage")).to_have_count(0)
    page.get_by_test_id("mobile-tab-board").click()
    page.get_by_test_id("btn-board-filter").click()
    expect(page.get_by_test_id("board-filter-pop")).to_be_in_viewport(ratio=1)
    page.keyboard.press("Escape")
    expect(page.get_by_test_id("board-filter-pop")).to_have_count(0)
    # The topics tab returns to the same chat, and the chat's back button to the topic list.
    page.get_by_test_id("mobile-tab-topics").click()
    page.get_by_test_id("chat-back").click()
    expect(page.get_by_test_id("mobile-home")).to_be_visible()
    page.set_viewport_size({"width": 1440, "height": 900})


def capture_theme(browser, base_url, theme, out_dir, *, check_layout=False):
    context = browser.new_context(viewport={"width": 1440, "height": 900}, device_scale_factor=1)
    context.add_init_script(
        "window.localStorage.setItem('infinite-code:theme', %s);" % json.dumps(theme)
    )
    page = context.new_page()

    console_errors = []
    page_errors = []
    failed_requests = []
    rpc_calls = []

    def on_console(msg):
        if msg.type == "error":
            console_errors.append(msg.text[:300])

    def on_pageerror(err):
        page_errors.append(str(err)[:300])

    def on_response(resp):
        if resp.status >= 400:
            failed_requests.append({"url": resp.url, "status": resp.status})
        if "/api/rpc/" in resp.url:
            rpc_calls.append({"name": resp.url.rsplit("/", 1)[-1], "status": resp.status})

    page.on("console", on_console)
    page.on("pageerror", on_pageerror)
    page.on("response", on_response)

    page.goto(base_url, wait_until="domcontentloaded", timeout=30000)
    page.wait_for_selector("header.ic-topbar", timeout=15000)
    page.wait_for_timeout(800)

    # Dismiss onboarding if shown on a fresh dataDir
    skip_btn = page.get_by_role("button", name="跳过引导")
    onboarding_shown = skip_btn.count() > 0
    if onboarding_shown:
        skip_btn.first.click()
        page.wait_for_timeout(500)

    theme_meta = page.evaluate(
        """() => {
          const el = document.documentElement;
          const bodyCs = getComputedStyle(document.body);
          return {
            title: document.title,
            wordmark: document.querySelector('.ic-brand-name')?.textContent,
            palette: el.dataset.palette || '',
            dataTheme: el.dataset.theme || '',
            colorScheme: el.style.colorScheme || '',
            bodyBg: bodyCs.backgroundColor,
            bodyColor: bodyCs.color,
          };
        }"""
    )

    body_text = page.inner_text("body")
    leaks = {}
    wb_leaks = check_forbidden(body_text)
    if wb_leaks:
        leaks["workbench"] = wb_leaks

    os.makedirs(out_dir, exist_ok=True)
    wb_path = os.path.join(out_dir, "workbench-%s.png" % theme)
    page.screenshot(path=wb_path, full_page=False)

    shots = {"workbench": wb_path}
    if check_layout:
        check_workbench_layout(page)

    def capture_view(key, test_id):
        page.get_by_test_id(test_id).wait_for(state="visible", timeout=15000)
        # Playwright can report a pane as visible on the first transparent frame.
        # Wait for finite transitions on the pane and its ancestors.
        page.wait_for_function(
            """testId => {
              const el = document.querySelector('[data-testid="' + testId + '"]');
              if (!el?.getClientRects().length) return false;
              for (let p = el; p; p = p.parentElement) {
                if (getComputedStyle(p).opacity === '0') return false;
                if (p.getAnimations().some(a => a.playState === 'running'
                    && a.effect?.getComputedTiming().endTime !== Infinity)) return false;
              }
              return true;
            }""",
            arg=test_id, timeout=15000,
        )
        found = check_forbidden(page.inner_text("body"))
        if found:
            leaks[key] = found
        shots[key] = os.path.join(out_dir, "%s-%s.png" % (key, theme))
        page.screenshot(path=shots[key], full_page=False)

    # Require each destination. The former combined diagnostics/quota tab no longer exists.
    page.get_by_role("button", name="Agent 团队", exact=True).click()
    capture_view("agents", "agents-view")
    page.get_by_role("button", name="额度与用量", exact=True).click()
    capture_view("quota", "quota-view")
    page.get_by_role("button", name="设置", exact=True).click()
    page.get_by_test_id("settings-tab-diagnostics").click()
    page.wait_for_function(
        """() => /^v[0-9]/.test(document.querySelector('[data-testid="diagnostics-view"] .ic-stat-value')?.textContent)""",
        timeout=15000,
    )
    page.get_by_test_id("diagnostics-view").scroll_into_view_if_needed()
    capture_view("diagnostics", "diagnostics-view")

    context.close()
    return {
        "theme": theme,
        "onboardingShown": onboarding_shown,
        "themeMeta": theme_meta,
        "consoleErrors": console_errors,
        "pageErrors": page_errors,
        "failedRequests": failed_requests,
        "forbiddenLeaks": leaks,
        "rpcCount": len(rpc_calls),
        "screenshots": shots,
    }


def parse_args(argv):
    parser = argparse.ArgumentParser(description="Verify infinite-code standalone UI in headless Chromium.")
    parser.add_argument("pos_url", nargs="?", help="Server URL (positional)")
    parser.add_argument("pos_out", nargs="?", help="Output directory or PNG path (positional)")
    parser.add_argument("--url", dest="url", help="Server URL (e.g. http://127.0.0.1:47100/)")
    parser.add_argument("--spawn", action="store_true", help="Spawn temporary isolated `node main.mjs --no-engine`")
    parser.add_argument("--themes", default="light,dark", help="Comma-separated themes (default: light,dark)")
    parser.add_argument("--out-dir", dest="out_dir", help="Directory for captured screenshots")
    parser.add_argument("--report", dest="report", help="Optional path to write JSON report")
    return parser.parse_args(argv)


def main(argv=None):
    args = parse_args(argv if argv is not None else sys.argv[1:])
    themes = [t.strip().lower() for t in args.themes.split(",") if t.strip()]
    if not themes:
        raise SystemExit("--themes must list at least one theme")

    if args.out_dir:
        out_dir = os.path.abspath(args.out_dir)
    elif args.pos_out:
        out_dir = os.path.dirname(os.path.abspath(args.pos_out)) if args.pos_out.endswith(".png") else os.path.abspath(args.pos_out)
    else:
        out_dir = tempfile.mkdtemp(prefix="infinite-code-ui-")

    proc = None
    tmp_root = None
    url = args.url or args.pos_url

    try:
        if args.spawn or not url:
            tmp_root = tempfile.mkdtemp(prefix="infinite-code-a3-")
            data_dir = os.path.join(tmp_root, "data")
            ws_dir = os.path.join(tmp_root, "workspace")
            port = find_free_port()
            url = "http://127.0.0.1:%d/" % port
            proc = subprocess.Popen(
                [
                    "node",
                    "main.mjs",
                    "--no-engine",
                    "--port",
                    str(port),
                    "--data-dir",
                    data_dir,
                    "--workspace",
                    ws_dir,
                ],
                cwd=REPO_ROOT,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            wait_for_server(url)

        exe = chromium_executable()
        with sync_playwright() as p:
            launch_kwargs = {"headless": True, "args": ["--mute-audio"]}
            if exe:
                launch_kwargs["executable_path"] = exe
            browser = p.chromium.launch(**launch_kwargs)
            browser_version = browser.version
            try:
                # Create the test topic only after the last fresh-start screenshot, never on --url.
                runs = [
                    capture_theme(browser, url, theme, out_dir, check_layout=proc is not None and i == len(themes) - 1)
                    for i, theme in enumerate(themes)
                ]
            finally:
                browser.close()

        ok = all(
            len(r["consoleErrors"]) == 0
            and len(r["pageErrors"]) == 0
            and len(r["failedRequests"]) == 0
            and len(r["forbiddenLeaks"]) == 0
            and r["themeMeta"].get("dataTheme") == r["theme"]
            and r["themeMeta"].get("title") == "WishRun · 念起，即行。"
            and r["themeMeta"].get("wordmark") == "WishRun"
            and r["themeMeta"].get("palette") == "moon"
            for r in runs
        )

        report = {
            "ok": ok,
            "url": url,
            "browser": sanitize_path(exe) if exe else "playwright-default",
            "browserVersion": browser_version,
            "themes": themes,
            "runs": runs,
        }
        payload = json.dumps(report, ensure_ascii=False, indent=2)
        if args.report:
            report_path = os.path.abspath(args.report)
            os.makedirs(os.path.dirname(report_path), exist_ok=True)
            with open(report_path, "w", encoding="utf-8") as fh:
                fh.write(payload + "\n")
        print(payload)
        return 0 if ok else 1
    finally:
        if proc is not None:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except Exception:
                proc.kill()
        if tmp_root:
            shutil.rmtree(tmp_root, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
