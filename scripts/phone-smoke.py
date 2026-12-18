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
    page.set_viewport_size({'width':402,'height':666})
    # Use a local tile fixture so no test positions are sent to a provider.
    page.route('https://tile.openstreetmap.org/**',lambda r:r.fulfill(
        content_type='image/svg+xml',body='<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256"><rect width="256" height="256" fill="#447395"/></svg>'))
    js("""Object.defineProperty(navigator,'geolocation',{value:{
        watchPosition(cb){cb({coords:{latitude:33.85,longitude:-78.602,accuracy:3,heading:null,speed:0},timestamp:Date.now()});return 42},
        clearWatch(){}}});
        DeviceOrientationEvent.requestPermission=async()=>'denied'""")
    click('#setupGps')
    page.wait_for_function("G('compassStatus').textContent.includes('denied') && G('startTiles').textContent.includes('OpenStreetMap')")
    assert js("liveFix() && displayBearing()===null")
    click('#btnSensors')
    js("DeviceOrientationEvent.requestPermission=async()=>'granted'")
    click('#retryCompass')
    js("""const e=new Event('deviceorientation'); Object.assign(e,{webkitCompassHeading:0,webkitCompassAccuracy:4});
        window.dispatchEvent(e);renderFrame()""")
    assert js("hasHeading() && G('sHDG').textContent==='0°' && G('pHDG').classList.contains('ok')")
    click('.sensor-title button')
    js("""Object.assign(CRS,{pinA:{lat:33.8422,lon:-78.6103},pinB:{lat:33.8393,lon:-78.6054},wpts:[{lat:33.8271,lon:-78.6193,label:'1'}],activeMark:0});
        Object.assign(VIEW,{scale:12,ox:3,oy:-5,locked:true});
        NAV.headingAt-=15000;NAV.cog=92;NAV.sog=4;renderFrame()""")
    assert js("G('sHDG').textContent==='92°' && G('sHDG').nextElementSibling.textContent==='COG'")
    # Check the course overlay independently of cross-origin map pixels.
    click("#startBase")
    page.wait_for_function("!VIEW.map && !G('startTiles').textContent")
    assert js("G('cvLC').clientHeight>250 && G('cvLC').getContext('2d').getImageData(0,0,G('cvLC').width,G('cvLC').height).data.some((v,i)=>i%4===0 && v>230)")
    click('#startFit')
    click('.line-chart .expandMap')
    page.wait_for_function("G('cvLC').clientHeight>450")
    click('.line-chart .expandMap')
    click('#mBtnR')
    click('.chart-wrap .expandMap')
    page.wait_for_function("G('cvMain').clientHeight>450")
    click('.chart-wrap .expandMap')
    js("stopSensors();renderFrame()")
    assert js("displayBearing()===null && !hasHeading()")
    assert not errors,errors
    print("PASS map fit, tile fixture, expand, compass denial, retry, north, COG and stop")
    browser.close()
server.shutdown()
