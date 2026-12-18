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
    page.set_default_timeout(15000)
    js("""Object.assign(CRS,{pinA:{lat:33.8422,lon:-78.6103},pinB:{lat:33.8393,lon:-78.6054},
      wpts:[{label:'1',lat:33.8271,lon:-78.6193,rounding:'port'}],activeMark:0});
      Object.assign(NAV,{lat:33.8394,lon:-78.6055,sog:5,cog:20,gpsAt:Date.now(),gpsAcc:3});
      G('pCurrSet').value=90; G('pCurrDrift').value=1; G('pStartSegs').value=7;
      G('pStartLat').value=33.84075;G('pStartLon').value=-78.60785;
      setWind(215,12,'Manual')""")
    for mode in ["mid","pinB","custom","gps","optimized","pinA"]:
        js("""mode=>{NAV.gpsAt=Date.now();setMode('plan');setPlanStartMode(mode);
          G('pLeeway').value=mode==='mid'?0:3;runPlanAnalysis()}""", mode)
        page.wait_for_function("!G('planBtn').classList.contains('running')")
        assert js("!!PLAN.result"), (mode,js("G('planMsg').textContent"),errors)
        assert js("""()=>{const plan=PLAN.result.result,route=ACTIVE_RACE_SOLUTION;
          return route.totalEtaSec===plan.totalEta &&
            JSON.stringify(route.path)===JSON.stringify(plan.coursePortfolio.recommended.path) &&
            route.firstCommand.hdg===plan.legs[0].optHdg &&
            (PLAN.startMode!=='mid'||route.path.meta.inputSummary.leewayDegrees===0)}""")
        js("setMode('start');renderFrame()")
        assert js("G('ctsPost').textContent===PLAN.result.result.legs[0].optHdg+'°'"),mode
        js("setMode('race');renderFrame()")
        assert js("G('heroNum').textContent===G('ctsPost').textContent"),mode
        print(mode, js("[G('routeSource').textContent,G('heroNum').textContent,G('heroSub').textContent]"))
    assert js("PLAN.result.origin.label==='Pin A' && optPath[1].helm!==Math.round(optPath[1].track)")
    original = js("optPath")
    js("startGun();NAV.lat+=.001;setWind(235,11,'Manual');refreshOptPath()")
    assert js("optPath")==original
    click("#btnTimer")
    click("#mTimer .can")
    assert js("RACE.on && !!gunInt")
    click("#btnTimer")
    click("#cancelClock")
    click("#resetConfirm")
    assert js("!RACE.on && !gunInt && !G('gunBar').classList.contains('vis') && CRS.wpts.length===1")
    page.reload()
    assert js("!RACE.on && PLAN.result.origin.label==='Pin A' && G('pCurrDrift').value==='1'")
    assert js("optPath")==original
    js("""Object.assign(NAV,{lat:33.8394,lon:-78.6055,gpsAt:Date.now(),gpsAcc:3,sog:4,cog:0});
      startGun(true);renderFrame()""")
    assert js("ACTIVE_RACE_SOLUTION?.origin.mode==='gps' && ACTIVE_RACE_SOLUTION.windSnapshot.twd===235"),errors
    assert js("optPath")!=original
    click("#gunBar [aria-label='Reset clock']")
    click("#resetConfirm")
    assert js("!RACE.on && !RACE.started && !!previewPlan()")
    js("Object.assign(WIND,{twd:null,tws:null,src:null,observedAt:null,fetchedAt:null});startGun(true);renderFrame()")
    assert js("!ACTIVE_RACE_SOLUTION && G('heroNum').textContent==='---°'")
    # Full saved triangle. Replay GPS at the gun, the planned tack and both marks.
    import json
    with open('tactician-route-2026-06-28.json') as f:
        example=json.load(f)
    js("""e=>{
      stopGun(true);invalidateBrief();applyCourseState(e.course);
      polarTable=e.polar.table;polarAngles=Object.keys(polarTable).map(Number).sort((a,b)=>a-b);
      setMode('plan');setPlanStartMode('mid');setPlanWindMode('fixed');
      G('pTWD').value=196;G('pTWS').value=18;G('pLeeway').value=0;G('pCurrDrift').value=0;
      setWind(196,18,'Manual');runPlanAnalysis();
    }""",{'course':example['course'],'polar':{'table':example['polar']['table']}})
    page.wait_for_function("!G('planBtn').classList.contains('running')")
    assert js("PLAN.result?.result.legs.length===3"),js("G('planMsg').textContent")
    preview=js("optPath")
    assert preview[1]['type']=='tack'
    def move(pt):
        js("p=>Object.assign(NAV,{lat:p.lat,lon:p.lon,gpsAt:Date.now(),gpsAcc:3,cog:150,sog:5})",pt)
    move(preview[0])
    js("startGun(true);renderFrame()")
    assert js("optPath[1].helm")==preview[1]['helm']
    for pt in preview[1:-1]:
        move(pt)
        if pt.get('kind')=='mark':
            js("RACE.lastTap=0;advanceMark()")
        js("computeActiveRaceSolution('sim',false,true);renderFrame()")
        assert js("!!ACTIVE_RACE_SOLUTION && optPath.at(-1).kind==='finish'"),pt
        assert js("G('heroNum').textContent===optPath[1].helm+'°'"),pt
        assert js("optPath.filter(p=>p.kind==='mark').length===2-CRS.activeMark")
    move(preview[-1])
    js("RACE.lastTap=0;advanceMark();renderFrame()")
    assert js("RACE.finishedAt && RACE.splits.length===2 && !ACTIVE_RACE_SOLUTION")
    for angles,direction in [([357,358,359,0,1,2],'RIGHT'),([2,1,0,359,358,357],'LEFT')]:
        assert js("a=>{WIND.hist=a.map(twd=>({twd}));return [windTrend().t,windTrend().d,shiftNote()]}",angles)==[direction,'5.0',direction+' SHIFT']
    print('PASS June triangle, live tack, two port marks, finish, wind through north')
    assert not errors, errors
    print("PASS preview, cancel, restore, live handoff and missing wind")
    browser.close()
server.shutdown()
