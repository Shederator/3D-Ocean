#!/usr/bin/env python3
"""Capture HUD screenshots of the running VARUNA app for visual QA."""
import sys, asyncio
from playwright.async_api import async_playwright

URL = sys.argv[1] if len(sys.argv) > 1 else "http://localhost:3000"
OUT = sys.argv[2] if len(sys.argv) > 2 else "/tmp/shots"

import os
os.makedirs(OUT, exist_ok=True)


async def main():
    async with async_playwright() as pw:
        browser = await pw.chromium.launch(args=[
            "--enable-unsafe-swiftshader", "--use-gl=swiftshader",
            "--no-sandbox", "--disable-dev-shm-usage",
        ])
        for label, w, h in (("desktop", 1680, 950), ("laptop", 1366, 820)):
            page = await browser.new_page(viewport={"width": w, "height": h},
                                          device_scale_factor=2)
            errors = []
            page.on("pageerror", lambda e: errors.append(str(e)))
            await page.goto(URL, wait_until="load", timeout=120_000)
            # wait for boot screen to clear
            try:
                await page.wait_for_selector("#boot-screen.hidden", timeout=90_000)
            except Exception:
                print(f"[{label}] boot screen did not clear")
            await page.wait_for_timeout(4500)
            await page.screenshot(path=f"{OUT}/{label}.png")
            # crop: top bar and dock
            await page.locator("#topbar").screenshot(path=f"{OUT}/{label}-topbar.png")
            await page.locator("#dock").screenshot(path=f"{OUT}/{label}-dock.png")
            if label == "desktop":
                await page.locator("#left-rail").screenshot(path=f"{OUT}/rail.png")
                # anomaly + stats + a later month
                await page.click("#anom-toggle")
                await page.click("#btn-stats")
                await page.evaluate(
                    "document.querySelectorAll('.tl-month')[6].click()")
                await page.wait_for_timeout(3000)
                await page.screenshot(path=f"{OUT}/anomaly.png")
                await page.locator("#dock").screenshot(path=f"{OUT}/dock-anomaly.png")
                # colour scale editor open
                await page.click("#anom-toggle")
                await page.click("#lg-edit")
                await page.wait_for_timeout(1200)
                await page.screenshot(path=f"{OUT}/legend-editor.png")
            print(f"[{label}] ok  errors={errors}")
            await page.close()
        await browser.close()

asyncio.run(main())
