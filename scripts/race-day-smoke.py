"""Run from repo root with Python Playwright and Chromium installed."""
import os
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from playwright.sync_api import sync_playwright

server = ThreadingHTTPServer(("127.0.0.1", 0), SimpleHTTPRequestHandler)
threading.Thread(target=server.serve_forever, daemon=True).start()
with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.getenv("CHROMIUM"))
    page = browser.new_page(viewport={"width": 375, "height": 667})
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("console", lambda m: errors.append(m.text) if m.type == "error" and "resource" not in m.text else None)
    page.set_default_timeout(4000)
    page.goto(f"http://127.0.0.1:{server.server_port}/")
    page.evaluate("navigator.serviceWorker.ready.then(()=>true)")
    js = page.evaluate
    click = page.click
    click("#welcome button:last-child")
    page.wait_for_function("RACE.started && optPath.length>1")
    assert js("practicing && !localStorage.getItem(LS)")
    click("#exitPractice")
    page.wait_for_selector("#welcome")
    click("#welcome button:first-of-type")
    for field, value in dict(cALat=33.84,cALon=-78.61,cBLat=33.84,cBLon=-78.60).items():
        page.fill("#"+field,str(value))
    click("#mCourse .mtab:nth-child(2)")
    for lat in ['33.85','33.86']:
        page.fill("#wLat",lat)
        page.fill("#wLon","-78.605")
        click('button[onclick="addWpt()"]')
    click('button[onclick="saveCourse()"]')
    page.wait_for_function("!COURSE_EDIT")
    js("setWind(215,12,'Manual');startGun()")
    epoch = js("RACE.epoch")
    page.reload()
    assert js("RACE.epoch") == epoch and js("CRS.wpts.length===2 && !NAV.gpsAt")
    fix = "onGPS({coords:{latitude:33.85,longitude:-78.605,accuracy:4,speed:3,heading:0},timestamp:Date.now()})"
    js(fix)
    assert js("NAV.sog>5.8 && NAV.sog<5.9 && CRS.activeMark===0")
    js("RACE.epoch=Date.now()-65000;tickGun()")
    page.wait_for_function("appMode==='race' && RACE.started && CRS.activeMark===0")
    assert js("G('gunTime').textContent.startsWith('1:0')")
    click("#maBtnV")
    assert js("CRS.activeMark===1")
    click("#undoRound")
    assert js("CRS.activeMark===0")
    click("#maBtnV")
    js("NAV.gpsAt-=18000; dirty=true")
    page.wait_for_function("G('heroNum').textContent==='---°'")
    js(fix)
    page.wait_for_timeout(550)
    click("#maBtnV")
    assert js("onFinishLeg() && !RACE.finishedAt && activeSolutionTargets()[0].kind==='finish'")
    page.context.set_offline(True)
    page.reload()
    page.wait_for_function("RACE.started && onFinishLeg() && !NAV.gpsAt")
    click("#maBtnV")
    page.wait_for_selector("#mResults.open")
    assert js("G('splitList').rows.length===3 && RACE.finishedAt>RACE.epoch")
    click("#mResults .sec")
    assert js("RACE.on && !RACE.finishedAt && onFinishLeg()")
    click("#maBtnV")
    page.reload()
    assert js("!!RACE.finishedAt && RACE.splits.length===2 && !RACE.on")
    assert not errors, errors
    print("PASS practice isolation, course form, reload, GPS, countdown, rounding, stale fix, offline finish, undo and results")
    browser.close()
server.shutdown()
