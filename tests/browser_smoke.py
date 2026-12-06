"""Optional browser tests. Run with Playwright and a Chromium installation."""
import json
import os
import tempfile
import threading
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

from server import make_server


def verify(browser, url):
    laptop = browser.new_context()
    phone = browser.new_context(viewport={"width": 390, "height": 844}, is_mobile=True)
    a = laptop.new_page()
    b = phone.new_page()
    errors = []
    a.on("pageerror", lambda error: errors.append(str(error)))
    b.on("pageerror", lambda error: errors.append(str(error)))
    a.goto(url)
    a.get_by_role("button", name="Create workspace").click()
    expect(a.locator("#status")).to_have_text("Synced")
    a.get_by_role("button", name="Compose", exact=True).click()
    a.locator("#title").fill("Device handoff test")
    a.locator("#metric").select_option("recall")
    a.locator("#selected").select_option("PCSR only")
    expect(a.locator("#status")).to_have_text("Synced")
    a.locator("#share").click()
    editor = a.locator("#editUrl").input_value()
    viewer = a.locator("#viewUrl").input_value()
    a.get_by_role("button", name="Close device links").click()
    b.goto(editor)
    expect(b.locator("#title")).to_have_value("Device handoff test")
    expect(b.locator("#metric")).to_have_value("recall")
    expect(b.locator("#selected")).to_have_value("PCSR only")
    expect(b.locator("#pageTitle")).to_have_text("Compose comparison")

    a.wait_for_function("navigator.serviceWorker.controller !== null")
    laptop.set_offline(True)
    a.locator("#title").fill("Offline title")
    a.reload()
    expect(a.locator("#title")).to_have_value("Offline title")
    expect(a.locator("#status")).to_contain_text("Offline")
    b.locator("#metric").select_option("precision")
    expect(b.locator("#status")).to_have_text("Synced")
    laptop.set_offline(False)
    expect(a.locator("#status")).to_have_text("Synced", timeout=12000)
    expect(a.locator("#metric")).to_have_value("precision")
    expect(b.locator("#title")).to_have_value("Offline title", timeout=12000)

    laptop.set_offline(True)
    a.locator("#title").fill("Laptop draft")
    b.locator("#title").fill("Phone draft")
    expect(b.locator("#status")).to_have_text("Synced")
    laptop.set_offline(False)
    expect(a.locator("#conflicts")).to_contain_text("Laptop draft", timeout=12000)
    expect(a.locator("#conflicts")).to_contain_text("Phone draft")
    a.reload()
    expect(a.locator("#conflicts")).to_contain_text("Phone draft", timeout=12000)
    a.get_by_role("button", name="Keep this device for Chart title").click()
    expect(a.locator("#status")).to_have_text("Synced", timeout=12000)
    expect(b.locator("#title")).to_have_value("Laptop draft", timeout=12000)

    # Real imported values drive the chart, selectors, and comparison calculation.
    a.get_by_role("button", name="Data", exact=True).click()
    rows = [
        {"model": "Custom baseline", "map50": .2, "map5095": .1, "precision": .3, "recall": .2},
        {"model": "Custom run", "map50": .6, "map5095": .4, "precision": .55, "recall": .4},
    ]
    a.locator("#import").set_input_files({"name": "results.json", "mimeType": "application/json",
                                         "buffer": json.dumps(rows).encode()})
    expect(a.locator("#results")).to_contain_text("Custom run")
    a.get_by_role("button", name="Compose", exact=True).click()
    expect(a.locator("#delta")).to_have_text("+25 pp")
    a.get_by_role("button", name="Review", exact=True).click()
    a.locator("#notes").fill("A draft carried across devices.")
    a.locator("#toggleInspector").click()
    expect(a.locator("#status")).to_have_text("Synced", timeout=12000)
    expect(b.locator("#pageTitle")).to_have_text("Review comparison", timeout=12000)
    expect(b.locator("#toggleInspector")).to_have_text("Show inspector")
    b.locator("#toggleInspector").click()
    expect(b.locator("#notes")).to_have_value("A draft carried across devices.")
    readonly = browser.new_page()
    readonly.goto(viewer)
    expect(readonly.locator("#role")).to_have_text("Read-only access")
    expect(readonly.locator("#notes")).to_be_disabled()
    expect(readonly.locator("#results")).to_contain_text("Custom run")
    assert not errors, errors


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory:
        with make_server("127.0.0.1", 0, Path(directory) / "browser.sqlite3") as server:
            worker = threading.Thread(target=server.serve_forever)
            worker.start()
            try:
                with sync_playwright() as playwright:
                    browser = playwright.chromium.launch(executable_path=os.getenv("CHROMIUM"),
                                                         args=["--no-sandbox"])
                    verify(browser, f"http://127.0.0.1:{server.server_port}/")
                print("PASS: cross-device handoff, offline reload, merge, conflict recovery, import, and read-only view")
            finally:
                server.shutdown()
                worker.join()
