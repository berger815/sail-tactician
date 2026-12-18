'use strict';
// ╔══════════════════════════════════════════════════════╗
// ║  TACTICIAN v08 · Plan + Start + Race                ║
// ║  A* routing · wind sources · RAF loop               ║
// ╚══════════════════════════════════════════════════════╝

// ── KALMAN ───────────────────────────────────────────────
class K1D{constructor(Q=0.05,R=8){this.Q=Q;this.R=R;this.P=10;this.x=null}
update(z){if(this.x===null){this.x=z;return z}this.P+=this.Q;const K=this.P/(this.P+this.R);let d=z-this.x;if(d>180)d-=360;if(d<-180)d+=360;this.x=((this.x+K*d)%360+360)%360;this.P*=(1-K);return this.x}
reset(){this.x=null;this.P=10}}
class KLin{constructor(Q=0.02,R=2){this.Q=Q;this.R=R;this.P=5;this.x=null}
update(z){if(this.x===null){this.x=z;return z}this.P+=this.Q;const K=this.P/(this.P+this.R);this.x+=K*(z-this.x);this.P*=(1-K);return this.x}
reset(){this.x=null;this.P=5}}
// Heading buffer — 5-reading rolling average before Kalman
const _hdgBuf=[];function smoothHdg(raw){_hdgBuf.push(raw);if(_hdgBuf.length>5)_hdgBuf.shift();if(_hdgBuf.length<2)return raw;let s=0,ref=_hdgBuf[0];_hdgBuf.forEach(h=>{let d=h-ref;if(d>180)d-=360;if(d<-180)d+=360;s+=d;});return((ref+s/_hdgBuf.length)%360+360)%360;}
// Position Kalman — smooths lat/lon independently
// Simple EMA position smoother — alpha=0.3 means 30% new, 70% old
// Avoids Kalman miscalibration on decimal degree scale
class EMAPos{constructor(alpha=0.25){this.a=alpha;this.x=null}
update(z){if(this.x===null){this.x=z;return z}this.x=this.x*(1-this.a)+z*this.a;return this.x}
reset(){this.x=null}}
const kfH=new K1D(0.05,8),kfS=new KLin(0.02,2),kfW=new K1D(0.02,6);
const kfLat=new EMAPos(0.15),kfLon=new EMAPos(0.15);

// ── HARDENING / ERROR GUARDS ─────────────────────────────
// These wrappers preserve behavior while preventing one bad render/path calculation
// from killing the whole UI loop on mobile Safari.
function reportErr(scope,err){
  console.error('[TACTICIAN]',scope,err);
  try{toast(scope+' error — see console');}catch(_){}
}
function safeRun(scope,fn,fallback){
  try{return fn();}
  catch(err){reportErr(scope,err);return fallback;}
}

// ── WIND SOURCES ──────────────────────────────────────────
const WSRCS=[
  {id:'openmeteo',name:'Open-Meteo',info:'NWP model · updates every fetch'},
  {id:'41004',name:'NOAA Buoy 41004',info:'SE of Charleston · 40nm offshore'},
  {id:'41013',name:'NOAA Buoy 41013',info:'Frying Pan Shoals · 30nm SW'},
  {id:'41047',name:'NOAA Buoy 41047',info:'NE Cape Fear · 45nm SE'},
  {id:'manual',name:'Manual Entry',info:'Enter direction and speed below'}
];
// Dynamic buoy list — starts with defaults, updated by search
// Dynamic source list is held directly in WSRCS after nearby-buoy searches.

async function searchNearbyBuoys(){
  const statusEl=G('buoySearchStatus');
  statusEl.style.display='block';
  statusEl.style.color='var(--amber)';
  statusEl.textContent='Searching NOAA stations…';
  // Use boat position or course center
  const la=NAV.lat||(CRS.pinA?CRS.pinA.lat:33.84);
  const lo=NAV.lon||(CRS.pinA?CRS.pinA.lon:-78.61);
  try{
    // NOAA Tides and Currents metadata API — stations within radius
    const url=`https://api.tidesandcurrents.noaa.gov/mdapi/prod/webapi/stations.json?type=meteo&units=english`;
    const resp=await fetch(url);
    const data=await resp.json();
    if(!data.stations){throw new Error('no stations');}
    // Filter to wind-reporting stations within 150nm
    const R=6371;
    const nearby=data.stations.filter(s=>{
      if(!s.lat||!s.lng)return false;
      const dLat=(s.lat-la)*Math.PI/180,dLon=(s.lng-lo)*Math.PI/180;
      const a=Math.sin(dLat/2)**2+Math.cos(la*Math.PI/180)*Math.cos(s.lat*Math.PI/180)*Math.sin(dLon/2)**2;
      s._dist=R*2*Math.atan2(Math.sqrt(a),Math.sqrt(1-a))*0.539957; // nm
      return s._dist<150;
    }).sort((a,b)=>a._dist-b._dist).slice(0,8);
    if(!nearby.length){statusEl.style.color='var(--red)';statusEl.textContent='No stations found within 150nm';return;}
    // Build dynamic source list — keep Open-Meteo and Manual, replace buoys
    const buoySrcs=nearby.map(s=>({
      id:s.id,
      name:s.name||s.id,
      info:`NOAA · ${s._dist.toFixed(0)}nm away`,
      lat:s.lat,lon:s.lng
    }));
    // Rebuild WSRCS: OpenMeteo + found buoys + Manual
    WSRCS.length=0;
    WSRCS.push({id:'openmeteo',name:'Open-Meteo',info:'NWP model · updates every fetch'});
    buoySrcs.forEach(b=>WSRCS.push(b));
    WSRCS.push({id:'manual',name:'Manual Entry',info:'Enter direction and speed below'});
    // Don't reset to 0 if user has manual wind locked
    if(!WSRCS[windSrcIdx]||WSRCS[windSrcIdx].id!=='manual')windSrcIdx=0;
    saveState();
    renderWsrcList();
    statusEl.style.color='var(--green)';
    statusEl.textContent='Found '+buoySrcs.length+' stations nearby';
  }catch(e){
    // Fallback: try NDBC buoy list instead
    try{
      await searchNDBCFallback(la,lo,statusEl);
    }catch(e2){
      statusEl.style.color='var(--red)';
      statusEl.textContent='Search failed — check connection';
    }
  }
}

async function searchNDBCFallback(la,lo,statusEl){
  // Use a curated list of NDBC buoys for the SE US coast
  // Filter by proximity to provided coordinates
  const seCoast=[
    {id:'41002',name:'South Hatteras',lat:31.759,lon:-74.936},
    {id:'41004',name:'EDISTO',lat:32.501,lon:-79.099},
    {id:'41008',name:'GRAYS REEF',lat:31.402,lon:-80.869},
    {id:'41009',name:'CANAVERAL 20NM E',lat:28.519,lon:-80.166},
    {id:'41010',name:'CANAVERAL 120NM E',lat:28.878,lon:-78.485},
    {id:'41012',name:'ST AUGUSTINE',lat:30.041,lon:-80.533},
    {id:'41013',name:'FRYING PAN SHOALS',lat:33.436,lon:-77.743},
    {id:'41025',name:'DIAMOND SHOALS',lat:35.006,lon:-75.402},
    {id:'41035',name:'OFFSHORE WILMINGTON',lat:34.487,lon:-77.281},
    {id:'41036',name:'OFFSHORE CHARLESTON',lat:32.887,lon:-76.949},
    {id:'41047',name:'NE CAPE FEAR',lat:34.281,lon:-77.282},
    {id:'41048',name:'WEST BERMUDA',lat:31.845,lon:-69.592},
    {id:'BFTN7',name:'BEAUFORT NC',lat:34.718,lon:-76.671},
    {id:'CLKN7',name:'CAPE LOOKOUT',lat:34.622,lon:-76.526},
    {id:'MROS1',name:'MORRIS ISLAND SC',lat:32.673,lon:-79.913},
    {id:'NFBM6',name:'NAPLES FL',lat:26.132,lon:-81.808},
    {id:'SAUF1',name:'ST AUGUSTINE FL',lat:29.857,lon:-81.265},
    {id:'SAPN7',name:'WRIGHTSVILLE BCH NC',lat:34.213,lon:-77.792},
    {id:'JNOS1',name:'NORTH INLET SC',lat:33.351,lon:-79.183},
    {id:'41029',name:'CAPERS',lat:32.813,lon:-79.634},
  ];
  const R=6371;
  const nearby=seCoast.map(s=>{
    const dLat=(s.lat-la)*Math.PI/180,dLon=(s.lon-lo)*Math.PI/180;
    const a=Math.sin(dLat/2)**2+Math.cos(la*Math.PI/180)*Math.cos(s.lat*Math.PI/180)*Math.sin(dLon/2)**2;
    s._dist=R*2*Math.atan2(Math.sqrt(a),Math.sqrt(1-a))*0.539957;
    return s;
  }).filter(s=>s._dist<200).sort((a,b)=>a._dist-b._dist).slice(0,8);
  if(!nearby.length){throw new Error('none nearby');}
  WSRCS.length=0;
  WSRCS.push({id:'openmeteo',name:'Open-Meteo',info:'NWP model · updates every fetch'});
  nearby.forEach(s=>WSRCS.push({id:s.id,name:s.name,info:`NDBC · ${s._dist.toFixed(0)}nm away`}));
  WSRCS.push({id:'manual',name:'Manual Entry',info:'Enter direction and speed below'});
  if(!WSRCS[windSrcIdx]||WSRCS[windSrcIdx].id!=='manual')windSrcIdx=0;
  renderWsrcList();
  statusEl.style.color='var(--green)';
  statusEl.textContent='Found '+nearby.length+' NDBC stations nearby';
}

function renderWsrcList(){
  const el=G('wsrcList');el.innerHTML='';
  WSRCS.forEach((s,i)=>{
    const d=document.createElement('div');
    d.className='wsrc'+(i===windSrcIdx?' on':'');
    d.innerHTML=`<div class="wsrc-dot"></div><div><div class="wsrc-name">${s.name}</div><div class="wsrc-info">${s.info}</div></div>`;
    d.onclick=()=>{windSrcIdx=i;renderWsrcList();};
    el.appendChild(d);
  });
}
async function fetchSelWind(){
  const s=WSRCS[windSrcIdx];closeModal('mWind');
  if(s.id==='manual'){setManualWind();return;}
  G('btnWind').classList.add('on');
  try{
    if(s.id==='openmeteo'){await fetchOpenMeteo();}
    else{await fetchNDBC(s.id,s.name);}
  }catch(e){pill('pWND','warn');toast('Wind fetch failed');}
  G('btnWind').classList.remove('on');
}
async function fetchOpenMeteo(){
  const la=NAV.lat||33.86,lo=NAV.lon||-78.98;
  const u=`https://api.open-meteo.com/v1/forecast?latitude=${la.toFixed(4)}&longitude=${lo.toFixed(4)}&current=wind_speed_10m,wind_direction_10m&wind_speed_unit=kn&forecast_days=1`;
  const d=await(await fetch(u)).json();
  if(d.current){
    const stamp=String(d.current.time||'');
    const iso=stamp&&!(stamp.endsWith('Z')||/[+-]\d\d:\d\d$/.test(stamp))?stamp+'Z':stamp;
    setWind(d.current.wind_direction_10m,d.current.wind_speed_10m,'Open-Meteo',Date.parse(iso));
  }
}
async function fetchNDBC(id,name){
  const url=`https://www.ndbc.noaa.gov/data/latest_obs/${id}.txt`;
  try{
    const txt=await(await fetch(url)).text();
    const obs=TacticianCore.parseNdbcLatestObservation(txt,id);
    if(obs)setWind(obs.direction,obs.speedKnots,name,obs.observedAt);
    else throw new Error('no data');
  }catch{
    toast(`${name} unavailable, trying Open-Meteo`);
    await fetchOpenMeteo();
  }
}
// WIND CONVENTION: WIND.twd is always the direction the wind blows FROM (meteorological/nautical standard).
// All routing math uses this convention: stbd tack hdg = normA(WIND.twd - optAngle).
// Open-Meteo wind_direction_10m and NOAA WDIR are both FROM-direction — no conversion needed.
function setWind(twd,tws,src,observedAt){
  // Sanity check — reject bad data
  if(isNaN(twd)||isNaN(tws)||tws<0||tws>60||twd<0||twd>360){
    toast('Bad wind data — ignored');return;
  }
  // If we have history, reject single reading that jumps >40deg from recent avg
  if(WIND.hist.length>=3){
    const recent=WIND.hist.slice(-3);
    const avg=recent.reduce((s,e)=>s+e.twd,0)/recent.length;
    let diff=Math.abs(twd-avg);if(diff>180)diff=360-diff;
    if(diff>40&&src!=='Manual'&&src!=='Demo'){
      toast(`Wind jump ${Math.round(diff)}° ignored`);return;
    }
  }
  // Manual and Demo bypass Kalman — set directly and reset filter
  if(src==='Manual'||src==='Demo'){
    kfW.reset();kfW.x=twd;WIND.twd=twd;
  }else{
    WIND.twd=kfW.update(twd);
  }
  WIND.tws=tws;WIND.fetchedAt=Date.now();WIND.observedAt=Number.isFinite(observedAt)?observedAt:Date.now();WIND.src=src||'Unknown';
  WIND.hist.push({t:Date.now(),twd,tws});if(WIND.hist.length>30)WIND.hist.shift();
  pill('pWND','ok');toast('Wind '+Math.round(twd)+'° @ '+tws.toFixed(1)+'kt ('+src+')');
  dirty=true;saveState();
}
function setManualWind(){
  const twd=parseFloat(G('manTWD').value),tws=parseFloat(G('manTWS').value);
  if(isNaN(twd)||isNaN(tws)){toast('Enter direction and speed');return;}
  // Find manual entry index dynamically (position may shift after buoy search)
  const manIdx=WSRCS.findIndex(s=>s.id==='manual');
  windSrcIdx=manIdx>=0?manIdx:WSRCS.length-1;  // lock to manual
  setWind(twd,tws,'Manual');closeModal('mWind');
  renderWsrcList();  // show Manual as selected
  setTimeout(refreshOptPath,50);  // recompute path with new wind
}
function windAge(){
  if(!WIND.fetchedAt)return'';
  const m=Math.round((Date.now()-(WIND.observedAt||WIND.fetchedAt))/60000);
  if(m<1)return'just now';if(m===1)return'1 min ago';return`${m} min ago`;
}
function isWindStale(){return Date.now()-(WIND.observedAt||WIND.fetchedAt||0)>300000;}
setInterval(()=>{const cur=WSRCS[windSrcIdx];if(!practicing&&WIND.src!=='Manual'&&WIND.fetchedAt&&cur&&cur.id!=='manual')fetchSelWind();},5*60*1000);
// Gated recompute: only fires if wind, position, or course changed meaningfully.
// Prevents erratic route flickering from TREND scenario micro-shifts.
let _lastRefreshKey='';
setInterval(()=>{
  const windKey=WIND.twd!=null?Math.round(WIND.twd)+'_'+Math.round((WIND.tws||0)*2):'null';
  const posKey=NAV.lat!=null?Math.round(NAV.lat*5000)+'_'+Math.round(NAV.lon*5000):'null';
  const crsKey=CRS.wpts.length+'_'+(CRS.activeMark)+'_'+(CRS.pinA?'1':'0');
  const key=windKey+'|'+posKey+'|'+crsKey;
  if(key===_lastRefreshKey)return;
  _lastRefreshKey=key;
  refreshOptPath();dirty=true;
},10*1000);

// ── POLARS ────────────────────────────────────────────────
const PRESETS={
  // Approximate working polars. These are not certified VPP polars; they are
  // deliberately editable so the boat model can be tuned from logged SOG/BSP.
  compac35:{rows:[
    [0,0.0,0.0,0.0,0.0,0.0],
    [15,0.0,0.0,0.0,0.0,0.0],
    [30,1.2,1.6,1.8,1.9,2.0],
    [45,3.5,4.8,5.7,6.2,6.5],
    [60,4.0,5.3,6.1,6.5,6.8],
    [75,4.4,5.7,6.4,6.7,6.9],
    [90,4.6,5.8,6.5,6.8,7.0],
    [120,4.5,5.7,6.4,6.7,6.9],
    [150,4.0,5.1,5.8,6.2,6.3],
    [180,3.8,4.8,5.4,5.8,6.0]
  ]},
  j24:{rows:[[40,3.8,5.4,6.1,6.3,6.2],[52,4.1,5.8,6.5,6.7,6.6],[70,4.4,5.6,6.3,6.5,6.4],[90,4.2,5.4,6.1,6.3,6.2],[110,4.0,5.6,6.8,7.0,6.9],[135,3.6,5.2,6.5,6.7,6.6],[150,3.2,4.8,6.0,6.2,6.1]]},
  laser:{rows:[[40,3.0,4.2,4.8,4.6,4.4],[52,3.3,4.6,5.1,4.9,4.7],[70,3.5,4.4,4.9,4.7,4.5],[90,3.3,4.2,4.7,4.5,4.3],[110,3.1,4.4,5.2,5.0,4.8],[135,2.8,4.0,4.9,4.7,4.5],[150,2.5,3.7,4.5,4.3,4.1]]},
  c40:{rows:[[42,4.5,6.2,7.0,7.3,7.2],[52,4.9,6.6,7.4,7.7,7.6],[70,5.1,6.5,7.3,7.8,7.8],[90,4.9,6.4,7.2,7.8,7.9],[110,4.6,6.5,7.7,8.1,8.1],[135,4.2,6.0,7.5,8.0,8.0],[150,3.8,5.5,7.0,7.6,7.7]]},
  // Hobie 18 estimated polar — TWA vs TWS 6/10/15/20/25kt
  // Based on published Hobie 18 performance data and class racing experience.
  // No spinnaker. Upwind VMG peaks ~42-45° in moderate air.
  hobie18:{rows:[
    [0, 0.0,0.0,0.0,0.0,0.0],
    [30,0.0,0.0,0.0,0.0,0.0],
    [42,5.2,7.1,8.8,9.6,9.8],
    [52,5.6,7.6,9.2,9.9,10.0],
    [60,5.9,7.8,9.4,10.1,10.2],
    [75,6.1,8.0,9.6,10.3,10.4],
    [90,6.0,7.9,9.5,10.2,10.3],
    [110,5.8,8.0,10.1,11.0,11.2],
    [130,5.5,7.8,10.3,11.4,11.6],
    [150,4.8,7.0,9.4,10.6,10.8],
    [165,4.2,6.2,8.6,9.8,10.0],
    [180,3.8,5.5,7.8,9.0,9.2]
  ]}
};
function buildPolarDOM(rows){
  const tb=G('polarBody');tb.innerHTML='';
  rows.forEach(r=>{
    const tr=document.createElement('tr');
    tr.innerHTML=`<td style="font-family:var(--mono);font-size:10px;color:var(--muted);padding:2px">${r[0]}&deg;</td>`;
    for(let i=1;i<=POLAR_TWS.length;i++){
      const v=(r[i]!==undefined&&r[i]!==null)?r[i]:'';
      tr.innerHTML+=`<td><input type="number" step="0.1" min="0" max="20" data-twa="${r[0]}" data-ti="${i-1}" value="${v}"></td>`;
    }
    tb.appendChild(tr);
  });
}
function loadPolarPreset(){const k=G('polarPreset').value;if(!k||!PRESETS[k])buildPolarDOM([0,15,30,45,60,75,90,120,150,180].map(a=>[a,...POLAR_TWS.map(()=> '')]));else buildPolarDOM(PRESETS[k].rows);}
function commitPolar(persist=true){
  const tbl={};
  document.querySelectorAll('#polarBody input').forEach(i=>{
    const a=parseInt(i.dataset.twa),ti=parseInt(i.dataset.ti);
    if(!tbl[a])tbl[a]=POLAR_TWS.map(()=>0);
    tbl[a][ti]=parseFloat(i.value)||0;
  });
  polarTable=tbl;
  polarAngles=POLAR_TWS.map((_,ti)=>{
    let best=-Infinity,ang=45;
    Object.entries(tbl).forEach(([a,s])=>{
      const aa=parseInt(a);if(aa>90||aa<30)return;
      const bsp=(s[ti]||0);const v=bsp*Math.cos(aa*Math.PI/180);
      if(v>best){best=v;ang=aa;}
    });
    return ang;
  });
  if(persist)saveState();
}
function savePolar(){invalidateBrief();commitPolar();closeModal('mPolar');toast('Polar saved');refreshOptPath();}
function polarTwsBracket(tws){
  if(tws<=POLAR_TWS[0])return{lo:0,hi:0,t:0};
  const last=POLAR_TWS.length-1;
  if(tws>=POLAR_TWS[last])return{lo:last,hi:last,t:0};
  for(let i=0;i<last;i++){
    if(tws>=POLAR_TWS[i]&&tws<POLAR_TWS[i+1])return{lo:i,hi:i+1,t:(tws-POLAR_TWS[i])/(POLAR_TWS[i+1]-POLAR_TWS[i])};
  }
  return{lo:0,hi:0,t:0};
}
function pBSP(twa,tws){
  // Hard no-sail zone: no boat can point within 32° of true wind.
  // This guards against polar interpolation artefacts near 0°.
  if(twa<32||twa>175)return 0;
  if(!Object.keys(polarTable).length)return NAV.sog||4;
  const angs=Object.keys(polarTable).map(Number).sort((a,b)=>a-b);
  const at=Math.max(0,Math.min(180,Math.abs(twa)));
  const tb=polarTwsBracket(tws||10);
  let lo=angs[0],hi=angs[angs.length-1];
  if(at<=angs[0]){lo=hi=angs[0];}
  else if(at>=angs[angs.length-1]){lo=hi=angs[angs.length-1];}
  else{
    for(let i=0;i<angs.length-1;i++){if(at>=angs[i]&&at<=angs[i+1]){lo=angs[i];hi=angs[i+1];break;}}
  }
  const af=lo===hi?0:(at-lo)/(hi-lo);
  const s=(a,ti)=>{const row=polarTable[a]||[];const v=row[ti];return isFinite(v)?v:0;};
  const slo=s(lo,tb.lo)*(1-tb.t)+s(lo,tb.hi)*tb.t;
  const shi=s(hi,tb.lo)*(1-tb.t)+s(hi,tb.hi)*tb.t;
  return Math.max(0,slo*(1-af)+shi*af);
}
function optAng(tws){
  if(!polarAngles.length||!tws)return 42;
  const tb=polarTwsBracket(tws);
  return polarAngles[tb.lo]*(1-tb.t)+polarAngles[tb.hi]*tb.t;
}
function optDownwindAng(tws){
  // Best downwind VMG angle (TWA from bow, 90-180 range)
  // Computed from polar: maximize bsp * cos(180 - twa)
  const angs=Object.keys(polarTable).map(Number).sort((a,b)=>a-b)
    .filter(a=>a>=90);
  if(!angs.length)return 150;
  let best=-Infinity,bestAng=150;
  angs.forEach(a=>{
    const b=pBSP(a,tws)*Math.cos((180-a)*Math.PI/180);
    if(b>best){best=b;bestAng=a;}
  });
  return bestAng;
}

// ── LEG CLASSIFIER ───────────────────────────────────────
function classifyLeg(mb){
  if(WIND.twd===null)return'upwind';
  // angDiff(wind_from, mark_bearing):
  // abs~0   = mark is toward wind source = UPWIND
  // abs~180 = mark is downwind           = DOWNWIND
  const a=Math.abs(angDiff(WIND.twd,mb));
  if(a<70)return'upwind';if(a>110)return'downwind';return'reach';
}
function legBearing(){
  // Use previous mark → current mark bearing for leg classification
  // More stable than live boat position which varies during leg
  const i=CRS.activeMark;
  if(i<0||i>=CRS.wpts.length)return null;
  const tgt=CRS.wpts[i];
  if(i===0){
    // First leg: start midpoint → mark 1
    if(CRS.pinA&&CRS.pinB){
      const mid=midLL(CRS.pinA,CRS.pinB);
      return brng(mid.lat,mid.lon,tgt.lat,tgt.lon);
    }
  }else{
    // Subsequent legs: previous mark → current mark
    const prev=CRS.wpts[i-1];
    return brng(prev.lat,prev.lon,tgt.lat,tgt.lon);
  }
  // Fallback to live boat position
  if(NAV.lat!==null)return brng(NAV.lat,NAV.lon,tgt.lat,tgt.lon);
  return null;
}

// ── TACTICS ──────────────────────────────────────────────
function tactics(){
  const tgt=activeMark();if(!tgt||WIND.twd===null||NAV.lat===null)return null;
  const mb=brng(NAV.lat,NAV.lon,tgt.lat,tgt.lon);  // live bearing for display
  const lb=legBearing()??mb;                         // stable bearing for leg type
  const leg=classifyLeg(lb),tws=WIND.tws||10,opt=optAng(tws);

  // Lateral component toward mark: positive means moving toward mark's side
  // Uses perpendicular to rhumb line (90deg clockwise from mark direction)
  function lateralToMark(hdg,bsp,markBrng){
    const vx=bsp*Math.sin(hdg*Math.PI/180),vy=bsp*Math.cos(hdg*Math.PI/180);
    const px=Math.cos(markBrng*Math.PI/180),py=-Math.sin(markBrng*Math.PI/180);
    return vx*px+vy*py;
  }

  if(leg==='upwind'){
    const sH=normA(WIND.twd-opt),pH=normA(WIND.twd+opt);
    const bsp_s=pBSP(angDiff(WIND.twd,sH),tws);
    const bsp_p=pBSP(angDiff(WIND.twd,pH),tws);
    const vmg_s=bsp_s*Math.cos(opt*Math.PI/180);
    const vmg_p=bsp_p*Math.cos(opt*Math.PI/180);
    const lat_s=lateralToMark(sH,bsp_s,lb);
    const lat_p=lateralToMark(pH,bsp_p,lb);
    const best=lat_s>=lat_p?'stbd':'port';
    const bH=best==='stbd'?sH:pH;
    const bV=best==='stbd'?vmg_s:vmg_p;
    const eff=Math.max(vmg_s,vmg_p)>0?bV/Math.max(vmg_s,vmg_p)*100:0;
    return{leg,best,bestHdg:bH,bestVMG:bV,eff,sH,pH,
           layS:normA(WIND.twd-opt+180),layP:normA(WIND.twd+opt+180),
           mb,shift:shiftNote()};
  }
  if(leg==='downwind'){
    const optD=optDownwindAng(tws);  // optimal downwind TWA e.g. 164°
    const sG=normA(WIND.twd+optD),pG=normA(WIND.twd-optD);
    const bsp_s=pBSP(optD,tws),bsp_p=pBSP(optD,tws);
    // Downwind VMG = bsp * cos(180 - optD), always positive
    const vmg=bsp_s*Math.cos((180-optD)*Math.PI/180);
    const lat_s=lateralToMark(sG,bsp_s,lb);
    const lat_p=lateralToMark(pG,bsp_p,lb);
    const best=lat_s>=lat_p?'stbd':'port';
    const bH=best==='stbd'?sG:pG;
    return{leg,best,bestHdg:bH,bestVMG:Math.max(0,vmg),eff:72,sG,pG,mb,shift:shiftNote()};
  }
  // Reach: direct bearing, real VMG
  const twa=angDiff(WIND.twd,mb),spd=pBSP(twa,tws);
  const vmg_reach=spd*Math.cos(angDiff(mb,lb)*Math.PI/180);
  const sd=shiftDeg();
  const note=Math.abs(sd)<2?'ON TRACK':sd<0?'LIFTED — SAIL HIGH':'HEADED — SAIL LOW';
  return{leg,best:'reach',bestHdg:mb,bestVMG:Math.max(0,vmg_reach),eff:78,mb,note,shift:shiftNote()};
}

// Post-start CTS — mirror Race mode's first-board instruction
function postStartCTS(){
  if(!CRS.wpts.length||WIND.twd===null||NAV.lat===null||NAV.lon===null)return null;
  const m1=CRS.wpts[0];

  // v06/17E: Start mode must use the same course-strategy path that Race mode
  // draws, not the older single-leg optimizer. The single-leg optimizer can pick
  // the opposite first board when the first-leg ETAs are tied, while Race mode
  // may choose the other board because the full course strategy wins.
  let path=null;
  if(typeof computeCourseStrategyPath==='function')path=computeCourseStrategyPath(NAV.lat,NAV.lon);
  if((!path||path.length<2) && typeof computePolarMultiTackPath==='function'){
    path=computePolarMultiTackPath(NAV.lat,NAV.lon,m1.lat,m1.lon);
  }
  if(!path||path.length<2){
    const pf=computeRoutePortfolio(NAV.lat,NAV.lon,m1.lat,m1.lon);
    const rec=pf&&(pf.recommended||((pf.all||[])[0]));
    path=rec&&rec.path;
  }

  if(path&&path.length>=2){
    const a=path[0],b=path[1],z=path[path.length-1];
    const hdg=brng(a.lat,a.lon,b.lat,b.lon);
    const whole=brng(a.lat,a.lon,(CRS.wpts[0]||z).lat,(CRS.wpts[0]||z).lon);
    const leg=(path.meta&&path.meta.leg)||classifyLeg(whole);
    const tack=leg==='reach'?'reach':tackFromCourse(hdg);
    const spd=(path.meta&&path.meta.avgVmg)||pBSP(angDiff(WIND.twd,hdg),WIND.tws||10)||0;
    return{hdg,tack,spd:Math.max(0,spd),leg,source:'race-course-path',label:path.meta&&path.meta.label,etaSec:path.meta&&path.meta.eta};
  }

  // Defensive fallback only: direct bearing if every optimizer fails.
  const mb=brng(NAV.lat,NAV.lon,m1.lat,m1.lon);
  const spd=pBSP(angDiff(WIND.twd,mb),WIND.tws||10);
  return{hdg:mb,tack:'reach',spd:Math.max(0,spd),leg:classifyLeg(mb),source:'fallback'};
}



// ── ROUTE PORTFOLIO / PARETO PLANNER ─────────────────────
// The planner now builds a portfolio of candidate routes, scores each route,
// removes dominated alternatives, then recommends the fastest route on the
// Pareto front. This prevents "a route" from pretending to be "the route".
function projectLL(la,lo,hdg,distM){
  const R=6371000,br=hdg*Math.PI/180,lat1=la*Math.PI/180,lon1=lo*Math.PI/180,d=distM/R;
  const lat2=Math.asin(Math.sin(lat1)*Math.cos(d)+Math.cos(lat1)*Math.sin(d)*Math.cos(br));
  const lon2=lon1+Math.atan2(Math.sin(br)*Math.sin(d)*Math.cos(lat1),Math.cos(d)-Math.sin(lat1)*Math.sin(lat2));
  return{lat:lat2*180/Math.PI,lon:((lon2*180/Math.PI+540)%360)-180};
}
function legSecondsByPolar(dM,hdg,tws){
  let bsp=pBSP(angDiff(WIND.twd,hdg),tws);
  if(!isFinite(bsp)||bsp<0.2)bsp=Math.max(0.2,NAV.sog||2.5);
  return dM/(bsp*0.514444);
}
function tackFromSignedTWA(twa){
  if(!Number.isFinite(twa))return 'none';
  return twa<0?'stbd':'port';
}
function tackFromCourse(hdg){
  if(WIND.twd===null||!Number.isFinite(hdg))return 'none';
  return tackFromSignedTWA(angDiff(WIND.twd,hdg));
}
function firstBoardSide(path){
  if(!path||path.length<2||WIND.twd===null)return null;
  const a=path[0],b=path[1];
  if(!a||!b||!Number.isFinite(a.lat)||!Number.isFinite(a.lon)||!Number.isFinite(b.lat)||!Number.isFinite(b.lon))return null;
  return tackFromCourse(brng(a.lat,a.lon,b.lat,b.lon));
}
function routeLabel(path){
  const m=path.filter(p=>p.type==='tack'||p.type==='gybe').length;
  if(!m)return 'DIRECT';
  const first=path.find(p=>p.type==='tack'||p.type==='gybe');
  const side=(firstBoardSide(path)||(first&&first.side)||'mix').toUpperCase();
  return `${side} ${m} ${first.type.toUpperCase()}${m>1?'S':''}`;
}
function clonePath(path){return path.map(p=>({...p}));}
function scoreRoute(path,planner){
  if(!path||path.length<2||WIND.twd===null)return null;
  const tws=WIND.tws||10;
  let eta=0,dist=0,tacks=0,gybes=0,minBoard=Infinity,bad=false;
  for(let i=0;i<path.length-1;i++){
    const a=path[i],b=path[i+1];
    const d=haversine(a.lat,a.lon,b.lat,b.lon);
    const h=brng(a.lat,a.lon,b.lat,b.lon);
    if(!isFinite(d)||d<0.1){bad=true;break;}
    dist+=d;minBoard=Math.min(minBoard,d);
    eta+=legSecondsByPolar(d,h,tws);
    if(b.type==='tack'){tacks++;eta+=CRS.tackDur;}
    if(b.type==='gybe'){gybes++;eta+=Math.max(8,CRS.tackDur*0.6);}
  }
  if(bad||!isFinite(eta))return null;
  const dMark=haversine(path[0].lat,path[0].lon,path[path.length-1].lat,path[path.length-1].lon);
  const avgVmg=dMark/(eta||1)/0.514444;
  const minBoardNm=(minBoard===Infinity?0:minBoard/1852);
  const shortBoardPenalty=Math.max(0,0.12-minBoardNm)*100; // strong anti-chatter bias
  const maneuverCount=tacks+gybes;
  const risk=Math.min(1,shortBoardPenalty/12 + maneuverCount*0.035 + Math.max(0,(dist/dMark)-1.55)*0.35);
  const confidence=Math.max(0.15,Math.min(0.95,0.90-risk*0.45-(isWindStale()?0.15:0)));
  return{path:clonePath(path),planner,label:routeLabel(path),etaSec:eta+shortBoardPenalty,rawEtaSec:eta,
         distNm:dist/1852,tackCount:tacks,gybeCount:gybes,maneuverCount,avgVmg,minBoardNm,risk,confidence};
}

// ── CONTROLLED WIND SCENARIO TESTING ─────────────────────
// This is deliberately not random Monte Carlo. It uses a small, explainable
// scenario set so the route recommendation can be stress-tested without
// inventing fantasy wind.
function controlledWindScenarios(){
  if(WIND.twd===null)return [];
  const baseTwd=WIND.twd,baseTws=WIND.tws||10;
  const out=[
    {name:'BASE',dtwd:0,dtws:0,weight:2},
    {name:'LEFT5',dtwd:-5,dtws:0,weight:1},
    {name:'RIGHT5',dtwd:5,dtws:0,weight:1},
    {name:'LIGHT',dtwd:0,dtws:-2,weight:1},
    {name:'HEAVY',dtwd:0,dtws:2,weight:1}
  ];
  // Controlled trend case: only include if the measured recent shift is meaningful.
  // Clamp to ±8° so one noisy history point cannot dominate the selection.
  let sd=0;
  try{sd=shiftDeg();}catch(e){sd=0;}
  if(isFinite(sd)&&Math.abs(sd)>=2){
    out.push({name:sd<0?'TREND-L':'TREND-R',dtwd:Math.max(-8,Math.min(8,sd)),dtws:0,weight:1});
  }
  return out.map(s=>({
    ...s,
    twd:normA(baseTwd+s.dtwd),
    tws:Math.max(3,Math.min(30,baseTws+s.dtws))
  }));
}
function scoreRouteUnderScenario(route,scenario){
  if(!route||!route.path||!scenario)return null;
  const oldTwd=WIND.twd,oldTws=WIND.tws;
  try{
    WIND.twd=scenario.twd;WIND.tws=scenario.tws;
    return scoreRoute(route.path,route.planner);
  }finally{
    WIND.twd=oldTwd;WIND.tws=oldTws;
  }
}
function applyWindScenarioTesting(scored){
  const scenarios=controlledWindScenarios();
  if(!scored.length||!scenarios.length)return {scenarios:[],totalWeight:0};
  scored.forEach(r=>{r.scenarioWins=0;r.scenarioWeight=0;r.scenarioTotal=scenarios.length;r.scenarioNames=[];r.scenarioBestEta=[];});
  let totalWeight=0;
  scenarios.forEach(sc=>{
    const ranked=scored.map(r=>{
      const sr=scoreRouteUnderScenario(r,sc);
      return sr?{r,eta:sr.etaSec,confidence:sr.confidence}:null;
    }).filter(Boolean).sort((a,b)=>a.eta-b.eta);
    if(!ranked.length)return;
    totalWeight+=sc.weight||1;
    const best=ranked[0];
    best.r.scenarioWins++;
    best.r.scenarioWeight+=(sc.weight||1);
    best.r.scenarioNames.push(sc.name);
    best.r.scenarioBestEta.push({name:sc.name,etaSec:best.eta});
  });
  scored.forEach(r=>{
    r.scenarioWeightTotal=totalWeight;
    r.scenarioWinPct=totalWeight?Math.max(0,Math.min(1,r.scenarioWeight/totalWeight)):0;
    // Blend base route confidence with controlled scenario robustness.
    // This keeps confidence explainable and prevents one random run from changing the answer.
    r.baseConfidence=r.confidence;
    r.confidence=Math.max(0.10,Math.min(0.96,0.60*r.confidence+0.40*r.scenarioWinPct));
  });
  return {scenarios,totalWeight};
}

function dominates(a,b){
  const eps=0.01;
  const betterOrEqual=(a.etaSec<=b.etaSec+eps && a.maneuverCount<=b.maneuverCount && a.risk<=b.risk+eps && a.confidence>=b.confidence-eps);
  const strictly=(a.etaSec<b.etaSec-eps || a.maneuverCount<b.maneuverCount || a.risk<b.risk-eps || a.confidence>b.confidence+eps);
  return betterOrEqual&&strictly;
}
function paretoFront(routes){
  return routes.filter(r=>!routes.some(o=>o!==r&&dominates(o,r))).sort((a,b)=>a.etaSec-b.etaSec);
}
function selectRoute(front,mode='race'){
  if(!front.length)return null;
  if(mode==='low-tack')return [...front].sort((a,b)=>a.maneuverCount-b.maneuverCount||a.etaSec-b.etaSec)[0];
  if(mode==='safe')return [...front].sort((a,b)=>b.confidence-a.confidence||a.etaSec-b.etaSec)[0];
  return front[0]; // race mode = fastest non-dominated ETA
}
function directCandidate(fLat,fLon,toLat,toLon){
  return[{lat:fLat,lon:fLon,type:'start'},{lat:toLat,lon:toLon,type:'mark'}];
}
function oneManeuverCandidates(fLat,fLon,toLat,toLon){
  if(WIND.twd===null||!Object.keys(polarTable).length)return [directCandidate(fLat,fLon,toLat,toLon)];
  const mb=brng(fLat,fLon,toLat,toLon),leg=classifyLeg(mb),tws=WIND.tws||10,opt=optAng(tws);
  if(leg==='reach')return [directCandidate(fLat,fLon,toLat,toLon)];
  const isUpwind=leg==='upwind',type=isUpwind?'tack':'gybe';
  const h1=isUpwind?normA(WIND.twd-opt):normA(WIND.twd+optDownwindAng(tws));
  const h2=isUpwind?normA(WIND.twd+opt):normA(WIND.twd-optDownwindAng(tws));
  const totalM=haversine(fLat,fLon,toLat,toLon);
  const out=[];
  [[h1,h2,'stbd'],[h2,h1,'port']].forEach(([ha,hb,startSide])=>{
    const tp=findTackPointDiag(fLat,fLon,ha,toLat,toLon,hb);
    if(tp.ok){
      const d1=haversine(fLat,fLon,tp.lat,tp.lon),d2=haversine(tp.lat,tp.lon,toLat,toLon);
      if(d1>=60&&d2>=60)out.push([{lat:fLat,lon:fLon,type:'start'},{lat:tp.lat,lon:tp.lon,type,side:startSide},{lat:toLat,lon:toLon,type:'mark'}]);
      return;
    }
    // Recovery: if the mathematically exact layline is behind the boat, do not
    // delete this tack family. Add a conservative tack-now candidate so Pareto
    // scoring can keep or reject it instead of silently collapsing one side.
    if(tp.reason==='BEHIND_BOAT'){
      const rec=recoveryCandidate(fLat,fLon,toLat,toLon,startSide,ha,hb,type,totalM);
      if(rec)out.push(rec);
    }
  });
  if(!isUpwind)out.push(directCandidate(fLat,fLon,toLat,toLon));
  return out;
}
function multiTackCandidates(fLat,fLon,toLat,toLon){
  if(WIND.twd===null||!Object.keys(polarTable).length)return [];
  const mb=brng(fLat,fLon,toLat,toLon),leg=classifyLeg(mb),tws=WIND.tws||10;
  if(leg==='reach')return [];
  const isUpwind=leg==='upwind',type=isUpwind?'tack':'gybe',opt=isUpwind?optAng(tws):optDownwindAng(tws);
  const totalM=haversine(fLat,fLon,toLat,toLon);
  const minBoardM=Math.max(160,Math.min(550,totalM*0.08)); // anti-chatter: no toy boards
  const maxManeuvers=totalM>7408?8:totalM>3704?6:totalM>1852?4:2;
  const boardFactors=[0.33,0.45,0.60,0.80,1.00];
  const baseBoard=Math.max(600,Math.min(2600,totalM/3.5));
  const hdgFor=side=>{
    if(isUpwind)return side==='stbd'?normA(WIND.twd-opt):normA(WIND.twd+opt);
    return side==='stbd'?normA(WIND.twd+opt):normA(WIND.twd-opt);
  };
  function build(startSide,boardM){
    let cur={lat:fLat,lon:fLon,type:'start'},side=startSide;
    const path=[cur];
    for(let i=0;i<=maxManeuvers;i++){
      const hCur=hdgFor(side),nextSide=side==='stbd'?'port':'stbd',hNext=hdgFor(nextSide);
      const lay=findTackPointDiag(cur.lat,cur.lon,hCur,toLat,toLon,hNext);
      if(lay.ok){
        const dLay=haversine(cur.lat,cur.lon,lay.lat,lay.lon);
        if(dLay<=boardM || i===maxManeuvers){
          if(dLay>minBoardM){path.push({lat:lay.lat,lon:lay.lon,type,side});cur={lat:lay.lat,lon:lay.lon};side=nextSide;}
          const dFin=haversine(cur.lat,cur.lon,toLat,toLon);
          if(dFin<minBoardM && path.length>2)return null;
          path.push({lat:toLat,lon:toLon,type:'mark'});
          return path;
        }
      }else if(lay.reason==='BEHIND_BOAT'){
        // Past the current layline: keep the family alive by switching sides
        // with a modest recovery board, then continue the normal search loop.
        if(i===maxManeuvers)return null;
        const recM=Math.max(minBoardM,Math.min(boardM*0.55,totalM*0.22));
        const rec=projectLL(cur.lat,cur.lon,hNext,recM);
        if(haversine(rec.lat,rec.lon,toLat,toLon)<=totalM*2.8){
          path.push({lat:rec.lat,lon:rec.lon,type,side,src:'recovery',reason:'BEHIND_BOAT'});
          cur={lat:rec.lat,lon:rec.lon};side=nextSide;
          continue;
        }
      }
      if(i===maxManeuvers)return null;
      const nxt=projectLL(cur.lat,cur.lon,hCur,boardM);
      if(haversine(nxt.lat,nxt.lon,toLat,toLon)>totalM*2.5)return null;
      path.push({lat:nxt.lat,lon:nxt.lon,type,side});
      cur={lat:nxt.lat,lon:nxt.lon};side=nextSide;
    }
    return null;
  }
  const routes=[];
  ['stbd','port'].forEach(side=>boardFactors.forEach(f=>{const r=build(side,baseBoard*f);if(r)routes.push(r);}));
  return routes;
}
function seededRand(seed){
  let x=(seed|0)||123456789;
  return function(){x=(1664525*x+1013904223)>>>0;return x/4294967296;};
}
function gaPathFromChrom(ch,fLat,fLon,toLat,toLon){
  if(WIND.twd===null||!Object.keys(polarTable).length)return null;
  const mb=brng(fLat,fLon,toLat,toLon),leg=classifyLeg(mb),tws=WIND.tws||10;
  if(leg==='reach')return null;
  const totalM=haversine(fLat,fLon,toLat,toLon);
  const isUpwind=leg==='upwind',type=isUpwind?'tack':'gybe',opt=isUpwind?optAng(tws):optDownwindAng(tws);
  const minBoardM=Math.max(140,Math.min(600,totalM*0.075));
  const hdgFor=side=>{
    if(isUpwind)return side==='stbd'?normA(WIND.twd-opt):normA(WIND.twd+opt);
    return side==='stbd'?normA(WIND.twd+opt):normA(WIND.twd-opt);
  };
  let side=ch.side,cur={lat:fLat,lon:fLon,type:'start'};
  const path=[cur];
  for(let i=0;i<ch.boards.length;i++){
    const hCur=hdgFor(side),nextSide=side==='stbd'?'port':'stbd',hNext=hdgFor(nextSide);
    const lay=findTackPointDiag(cur.lat,cur.lon,hCur,toLat,toLon,hNext);
    const boardM=Math.max(minBoardM,Math.min(totalM*0.9,totalM*ch.boards[i]));
    if(lay.ok){
      const dLay=haversine(cur.lat,cur.lon,lay.lat,lay.lon);
      // Allow the GA to finish early when the current board reaches a useful layline.
      if(dLay>minBoardM&&(dLay<=boardM*1.15||i===ch.boards.length-1)){
        path.push({lat:lay.lat,lon:lay.lon,type,side,src:'ga'});
        path.push({lat:toLat,lon:toLon,type:'mark'});
        return path;
      }
    }else if(lay.reason==='BEHIND_BOAT'&&i<ch.boards.length-1){
      const recM=Math.max(minBoardM,Math.min(boardM*0.55,totalM*0.22));
      const rec=projectLL(cur.lat,cur.lon,hNext,recM);
      if(haversine(rec.lat,rec.lon,toLat,toLon)<=totalM*2.8){
        path.push({lat:rec.lat,lon:rec.lon,type,side,src:'ga-recovery',reason:'BEHIND_BOAT'});
        cur={lat:rec.lat,lon:rec.lon};side=nextSide;
        continue;
      }
    }
    if(i===ch.boards.length-1)break;
    const nxt=projectLL(cur.lat,cur.lon,hCur,boardM);
    if(haversine(nxt.lat,nxt.lon,toLat,toLon)>totalM*2.6)return null;
    path.push({lat:nxt.lat,lon:nxt.lon,type,side,src:'ga'});
    cur={lat:nxt.lat,lon:nxt.lon};side=nextSide;
  }
  // Last chance: if the final alternating layline exists, use it; otherwise reject.
  const hCur=hdgFor(side),nextSide=side==='stbd'?'port':'stbd',hNext=hdgFor(nextSide);
  const lay=findTackPointDiag(cur.lat,cur.lon,hCur,toLat,toLon,hNext);
  if(lay.ok&&haversine(cur.lat,cur.lon,lay.lat,lay.lon)>minBoardM){
    path.push({lat:lay.lat,lon:lay.lon,type,side,src:'ga'});
    path.push({lat:toLat,lon:toLon,type:'mark'});
    return path;
  }
  return null;
}
function gaRandomChrom(rand,totalM){
  const maxMoves=totalM>7408?7:totalM>3704?5:totalM>1852?4:2;
  const n=1+Math.floor(rand()*maxMoves);
  const boards=[];
  for(let i=0;i<n;i++)boards.push(0.10+rand()*0.55);
  return{side:rand()<0.5?'stbd':'port',boards};
}
function gaMutate(ch,rand){
  const c={side:ch.side,boards:ch.boards.slice()};
  if(rand()<0.12)c.side=c.side==='stbd'?'port':'stbd';
  for(let i=0;i<c.boards.length;i++)if(rand()<0.45)c.boards[i]=Math.max(0.06,Math.min(0.85,c.boards[i]+(rand()-0.5)*0.20));
  if(rand()<0.10&&c.boards.length<8)c.boards.push(0.12+rand()*0.45);
  if(rand()<0.10&&c.boards.length>1)c.boards.splice(Math.floor(rand()*c.boards.length),1);
  return c;
}
function gaCross(a,b,rand){
  const n=Math.max(1,Math.min(a.boards.length,b.boards.length));
  const cut=Math.floor(rand()*n);
  return{side:rand()<0.5?a.side:b.side,boards:[...a.boards.slice(0,cut),...b.boards.slice(cut)].slice(0,8)};
}
function gaRouteCandidates(fLat,fLon,toLat,toLon){
  if(WIND.twd===null||!Object.keys(polarTable).length)return [];
  const totalM=haversine(fLat,fLon,toLat,toLon);
  if(totalM<350)return [];
  const seed=Math.round((fLat*10000)+(fLon*10000)+(toLat*10000)+(toLon*10000)+(WIND.twd||0)*10+(WIND.tws||0)*100);
  const rand=seededRand(seed);
  const popN=48,gens=16,eliteN=10;
  let pop=Array.from({length:popN},()=>gaRandomChrom(rand,totalM));
  function fit(ch){
    const path=gaPathFromChrom(ch,fLat,fLon,toLat,toLon);
    const sc=scoreRoute(path,'ga');
    if(!sc)return{ch,score:1e12,path:null,sc:null};
    // GA is a challenger: reward ETA, but punish chatter and weak confidence.
    const score=sc.etaSec + sc.risk*90 + (1-sc.confidence)*45 + Math.max(0,0.16-sc.minBoardNm)*220;
    return{ch,score,path,sc};
  }
  let ranked=[];
  for(let g=0;g<gens;g++){
    ranked=pop.map(fit).sort((a,b)=>a.score-b.score);
    const next=ranked.slice(0,eliteN).map(x=>x.ch);
    while(next.length<popN){
      const a=ranked[Math.floor(rand()*eliteN)].ch,b=ranked[Math.floor(rand()*eliteN)].ch;
      next.push(gaMutate(gaCross(a,b,rand),rand));
    }
    pop=next;
  }
  ranked=pop.map(fit).sort((a,b)=>a.score-b.score);
  const seen=new Set(),out=[];
  ranked.forEach(x=>{
    if(!x.path||!x.sc)return;
    const key=`${x.sc.maneuverCount}|${x.sc.distNm.toFixed(2)}|${Math.round(x.sc.etaSec/10)}|${x.ch.side}`;
    if(seen.has(key))return;seen.add(key);out.push(x.path);
  });
  return out.slice(0,8);
}
// ── COURSE STRATEGY OPTIMIZER ───────────────────────────
// Full-course layer: keeps the leg optimizer intact, then composes remaining
// marks plus the finish into a course ETA. The current tactical path remains
// the first leg, but optPath is extended to preview the whole course.
let coursePortfolio=null;
function midPt(a,b){return a&&b?{lat:(a.lat+b.lat)/2,lon:(a.lon+b.lon)/2}:null;}
function finishGateEnds(){
  if(CRS.finA&&CRS.finB)return {a:CRS.finA,b:CRS.finB,custom:true};
  if(CRS.pinA&&CRS.pinB)return {a:CRS.pinA,b:CRS.pinB,custom:false};
  return null;
}
function finishLinePointAt(frac){
  const g=finishGateEnds();
  if(!g)return null;
  const f=Math.max(0,Math.min(1,frac));
  return {
    lat:g.a.lat+(g.b.lat-g.a.lat)*f,
    lon:g.a.lon+(g.b.lon-g.a.lon)*f,
    frac:f,
    label:'Finish '+Math.round(f*100)+'% A→B',
    kind:'finish'
  };
}
function finishTarget(overrideFinish){
  if(overrideFinish&&overrideFinish.lat!=null)return {...overrideFinish,label:overrideFinish.label||'FIN',kind:'finish'};
  if(PLAN&&PLAN.optFinish&&PLAN.optFinish.lat!=null)return {...PLAN.optFinish,label:PLAN.optFinish.label||'OPT FIN',kind:'finish'};
  const g=finishGateEnds();
  const f=g?midPt(g.a,g.b):null;
  return f?{...f,label:'FIN',kind:'finish',frac:0.5}:null;
}
function courseTargets(overrideFinish){
  const out=[];
  const startIdx=Math.max(0,CRS.activeMark||0);
  for(let i=startIdx;i<CRS.wpts.length;i++)out.push({...CRS.wpts[i],kind:'mark',idx:i});
  const f=finishTarget(overrideFinish);
  if(f&&(out.length||onFinishLeg()))out.push(f);
  return out;
}
function routeEnd(route){const p=route&&route.path?route.path[route.path.length-1]:route&&route[route.length-1];return p?{lat:p.lat,lon:p.lon}:null;}
function pathLastHeading(path){if(!path||path.length<2)return null;const a=path[path.length-2],b=path[path.length-1];return brng(a.lat,a.lon,b.lat,b.lon);}
function pathFirstHeading(path){if(!path||path.length<2)return null;const a=path[0],b=path[1];return brng(a.lat,a.lon,b.lat,b.lon);}
function transitionPenaltySec(prevPath,nextPath){
  const h1=pathLastHeading(prevPath),h2=pathFirstHeading(nextPath);
  if(h1==null||h2==null)return 0;
  const turn=Math.abs(angDiff(h1,h2));
  return Math.min(35,turn/180*18); // mark rounding / acceleration allowance
}
function concatCoursePaths(paths){
  const out=[];
  paths.forEach((path,legIdx)=>{
    if(!path||!path.length)return;
    path.forEach((pt,i)=>{
      if(legIdx>0&&i===0)return;
      out.push({...pt,courseLeg:legIdx});
    });
  });
  return out;
}
function buildCourseStrategy(firstScore,targets){
  if(!firstScore||!targets.length)return null;
  let total=firstScore.etaSec,raw=firstScore.rawEtaSec||firstScore.etaSec;
  let man=firstScore.maneuverCount,conf=firstScore.confidence||0.5;
  const legs=[{label:targets[0].label||'1',score:firstScore,path:firstScore.path,planner:firstScore.planner}];
  let cur={lat:targets[0].lat,lon:targets[0].lon};
  let prevPath=firstScore.path;
  for(let i=1;i<targets.length;i++){
    const t=targets[i];
    const pf=computeRoutePortfolio(cur.lat,cur.lon,t.lat,t.lon);
    const best=pf.recommended||((pf.all||[])[0]);
    if(!best)return null;
    const trans=transitionPenaltySec(prevPath,best.path);
    total+=best.etaSec+trans; raw+=(best.rawEtaSec||best.etaSec)+trans;
    man+=best.maneuverCount; conf=Math.min(conf,best.confidence||0.5);
    legs.push({label:t.label||'FIN',score:best,path:best.path,planner:best.planner,transitionSec:trans});
    cur={lat:t.lat,lon:t.lon};prevPath=best.path;
  }
  const fullPath=concatCoursePaths(legs.map(l=>l.path));
  const windWins=firstScore.scenarioWins||0,windTot=firstScore.scenarioTotal||0;
  return{first:firstScore,legs,path:fullPath,totalEtaSec:total,rawEtaSec:raw,maneuverCount:man,confidence:conf,scenarioWins:windWins,scenarioTotal:windTot,
         label:`${plannerShort(firstScore.planner)} ${firstScore.label}`};
}
function fmtDur(sec){
  if(!isFinite(sec))return '--';
  sec=Math.max(0,Math.round(sec));
  const m=Math.floor(sec/60),s=sec%60;
  return `${m}:${String(s).padStart(2,'0')}`;
}
function plannerShort(planner){
  if(planner==='ga')return 'GA';
  if(planner==='layline')return 'DET';
  if(planner==='portfolio')return 'MULTI';
  return (planner||'ROUTE').toUpperCase().slice(0,5);
}
function confidencePct(v){return Math.round((v||0)*100);}
function updateModelPanel(){
  const panel=G('modelPanel'),win=G('mpWinner'),sum=G('mpSummary'),list=G('mpList'),diagEl=G('mpDiag'),courseEl=G('mpCourse');
  if(!panel||!win||!sum||!list)return;
  const pf=routePortfolio,rec=pf&&pf.recommended;
  if(!rec){panel.classList.remove('vis');return;}
  const all=(pf.all||[]).slice().sort((a,b)=>a.etaSec-b.etaSec);
  const front=(pf.alternatives||[]).slice();
  const frontSet=new Set(front);
  const rows=all.slice(0,5);
  const gap=all.find(r=>r!==rec)?Math.max(0,all.find(r=>r!==rec).etaSec-rec.etaSec):0;
  const src=plannerShort(rec.planner);
  win.textContent=src;
  win.className='mp-v'+(rec.planner==='ga'?' ga':'');
  sum.innerHTML=`ETA ${fmtDur(rec.etaSec)} · ${rec.maneuverCount}M · C${confidencePct(rec.confidence)}%<br>WIND ${rec.scenarioWins||0}/${rec.scenarioTotal||0} · GAP ${all.length>1?('+'+fmtDur(gap)):'--'}<br>POLAR ${Math.round(WIND.tws||0)}kt / ${Math.round(Math.abs(angDiff(WIND.twd||0,rec.path.length>1?brng(rec.path[0].lat,rec.path[0].lon,rec.path[1].lat,rec.path[1].lon):0)))}°`;
  if(courseEl){
    const cp=coursePortfolio&&coursePortfolio.recommended;
    if(cp){
      const legs=cp.legs.map((l,i)=>`${i+1}:${fmtDur(l.score.etaSec)}`).join(' ');
      courseEl.innerHTML=`COURSE ${fmtDur(cp.totalEtaSec)} · ${cp.maneuverCount}M · <span>${legs}</span>`;
    }else courseEl.textContent='COURSE --';
  }
  list.innerHTML='';
  rows.forEach((r,i)=>{
    const row=document.createElement('div');
    const isWin=r===rec,isFront=frontSet.has(r);
    row.className='mp-row'+(isWin?' win':'')+(r.planner==='ga'?' ga':'')+(isFront?'':' dim');
    const delta=isWin?'WIN':'+'+fmtDur(Math.max(0,r.etaSec-rec.etaSec));
    const tag=isFront?'':'× ';
    row.innerHTML=`<div>${i+1}</div><div class="mp-src">${tag}${plannerShort(r.planner)} ${r.label||''}</div><div class="mp-eta">${fmtDur(r.etaSec)}</div><div class="mp-man">${r.maneuverCount}M</div><div class="mp-ws">W${r.scenarioWins||0}/${r.scenarioTotal||0}</div><div class="mp-delta">${delta}</div>`;
    list.appendChild(row);
  });
  if(!rows.length)list.innerHTML='<div class="mp-empty">No route portfolio yet</div>';
  if(diagEl&&pf.diag){
    const d=pf.diag,rc=d.rawCounts||{},sc=d.scoredCounts||{},fc=d.frontCounts||{};
    diagEl.textContent=`GEN D${rc.layline||0}/M${rc.portfolio||0}/GA${rc.ga||0} · SCORE D${sc.layline||0}/M${sc.portfolio||0}/GA${sc.ga||0} · FRONT D${fc.layline||0}/M${fc.portfolio||0}/GA${fc.ga||0} · WIND ${(d.windScenarios||[]).map(x=>x.name).join('/')} · REJ ${d.rejected||0} DUP ${d.dupes||0}`;
  }
  panel.classList.add('vis');
}

// GA is live as a bounded challenger candidate generator above. It does not
// control the boat directly; it proposes routes, then the same scorer/Pareto
// filter must prove whether those routes are worth showing.

// ── LEGACY ONE-MANEUVER OPTIMAL PATH ─────────────────────
function computeOptPath(fLat,fLon,toLat,toLon){
  if(WIND.twd===null||!Object.keys(polarTable).length)
    return[{lat:fLat,lon:fLon,type:'start'},{lat:toLat,lon:toLon,type:'mark'}];
  const mb=brng(fLat,fLon,toLat,toLon);
  const leg=classifyLeg(mb),tws=WIND.tws||10,opt=optAng(tws),td=CRS.tackDur;
  if(leg==='reach')return[{lat:fLat,lon:fLon,type:'start'},{lat:toLat,lon:toLon,type:'mark'}];
  const isUpwind=leg==='upwind';
  const h1=isUpwind?normA(WIND.twd-opt):normA(WIND.twd+(180-opt));
  const h2=isUpwind?normA(WIND.twd+opt):normA(WIND.twd-(180-opt));
  const v1=pBSP(angDiff(WIND.twd,h1),tws)*Math.cos(isUpwind?opt*(Math.PI/180):(180-opt)*(Math.PI/180));
  const v2=pBSP(angDiff(WIND.twd,h2),tws)*Math.cos(isUpwind?opt*(Math.PI/180):(180-opt)*(Math.PI/180));
  const paths=[];
  [[h1,h2,v1,v2,'stbd'],[h2,h1,v2,v1,'port']].forEach(([ha,hb,va,vb,startSide])=>{
    const tp=findTackPoint(fLat,fLon,ha,toLat,toLon,hb);
    if(!tp)return;
    const d1=haversine(fLat,fLon,tp.lat,tp.lon);
    const d2=haversine(tp.lat,tp.lon,toLat,toLon);
    if(d1<10||d2<10)return;
    const tTotal=d1/(va*0.514444)+d2/(vb*0.514444)+td;
    const type=isUpwind?'tack':'gybe';
    paths.push({time:tTotal,path:[
      {lat:fLat,lon:fLon,type:'start'},
      {lat:tp.lat,lon:tp.lon,type,side:startSide},
      {lat:toLat,lon:toLon,type:'mark'}
    ]});
  });
  if(!paths.length)return[{lat:fLat,lon:fLon,type:'start'},{lat:toLat,lon:toLon,type:'mark'}];
  // For downwind only: compare against straight line — gybe only wins if faster
  // Upwind: never sail straight into wind. Reach: already handled above.
  if(!isUpwind){
    const dStraight=haversine(fLat,fLon,toLat,toLon);
    const vStraight=pBSP(Math.abs(angDiff(WIND.twd,mb)),tws);
    const tStraight=dStraight/(vStraight*0.514444);
    paths.push({time:tStraight,path:[
      {lat:fLat,lon:fLon,type:'start'},
      {lat:toLat,lon:toLon,type:'mark'}
    ]});
  }
  paths.sort((a,b)=>a.time-b.time);
  return paths[0].path;
}

function findTackPointDiag(la1,lo1,h1,la2,lo2,h2){
  const ref={lat:la1,lon:lo1};
  const B=ll2xy(ref,{lat:la2,lon:lo2});
  const d1={x:Math.sin(h1*Math.PI/180),y:Math.cos(h1*Math.PI/180)};
  const d2={x:Math.sin(h2*Math.PI/180),y:Math.cos(h2*Math.PI/180)};
  // Solve A+t*d1 = B+s*d2 => t*d1 - s*d2 = B
  const det=d1.x*(-d2.y)-(-d2.x)*d1.y;
  if(Math.abs(det)<0.001)return{ok:false,reason:'PARALLEL',det};
  const t=((B.x)*(-d2.y)-(-d2.x)*(B.y))/det;
  if(t<20)return{ok:false,reason:'BEHIND_BOAT',t};
  const R=6371000,la1r=la1*Math.PI/180;
  const iLat=la1+(t*d1.y)/R*180/Math.PI;
  const iLon=lo1+(t*d1.x)/(R*Math.cos(la1r))*180/Math.PI;
  const dMark=haversine(iLat,iLon,la2,lo2);
  const dTotal=haversine(la1,lo1,la2,lo2);
  if(dMark>dTotal*1.9)return{ok:false,reason:'PAST_MARK_LIMIT',t,dMark,dTotal};
  if(dMark<10)return{ok:false,reason:'TOO_CLOSE_TO_MARK',t,dMark,dTotal};
  return{ok:true,lat:iLat,lon:iLon,t,dMark,dTotal};
}
function findTackPoint(la1,lo1,h1,la2,lo2,h2){
  const r=findTackPointDiag(la1,lo1,h1,la2,lo2,h2);
  return r.ok?{lat:r.lat,lon:r.lon}:null;
}
function recoveryCandidate(fLat,fLon,toLat,toLon,startSide,hCurrent,hOpp,type,totalM){
  // Conservative one-step recovery used only when exact layline is behind us.
  // It prevents the portfolio from losing an entire tack family at the edge of
  // the upwind/downwind cone. Scoring still decides whether it is good.
  const recM=Math.max(30,Math.min(260,totalM*0.08));
  const p=projectLL(fLat,fLon,hOpp,recM);
  if(!isFinite(p.lat)||!isFinite(p.lon))return null;
  if(haversine(p.lat,p.lon,toLat,toLon)>totalM*2.8)return null;
  return[
    {lat:fLat,lon:fLon,type:'start'},
    {lat:p.lat,lon:p.lon,type,side:startSide,src:'recovery',reason:'BEHIND_BOAT'},
    {lat:toLat,lon:toLon,type:'mark'}
  ];
}

function refreshOptPath(){
  return safeRun('refreshOptPath',()=>{
    const tgt=activeMark();
    if(!tgt){optPath=[];return optPath;}

    // ── Determine routing origin based on race phase ──────────────
    // v08.41 STARTLINE:
    // For leg 1 before the gun, route from a legal start-line crossing point,
    // not from a boat/GPS position outside the pins. If the start optimizer has
    // produced a point, use it. Otherwise project live GPS onto the A-B line
    // and clamp it between Pin A and Pin B. After an actual started countdown
    // has passed the gun, route from live GPS as the boat is now racing.
    const gunHasGone = RACE.on && RACE.epoch && Date.now() >= RACE.epoch;
    const startLinePreview = CRS.activeMark===0 && CRS.pinA && CRS.pinB && !gunHasGone;
    let fromLat, fromLon;

    if(startLinePreview){
      const so = raceStartLineOrigin();
      fromLat=so.lat; fromLon=so.lon;
    } else if(NAV.lat!==null&&NAV.lon!==null){
      fromLat=NAV.lat; fromLon=NAV.lon;
    } else if(CRS.pinA && CRS.pinB && CRS.activeMark===0){
      const mid=midLL(CRS.pinA,CRS.pinB);
      fromLat=mid.lat; fromLon=mid.lon;
    } else {
      optPath=[];return optPath;
    }

    // ── Compute route ─────────────────────────────────────────────
    optPath=computePolarMultiTackPath(fromLat,fromLon,tgt.lat,tgt.lon)||
            computeOptPath(fromLat,fromLon,tgt.lat,tgt.lon);

    return optPath;
  },[]);
}

// ── START LINE ANALYSIS ──────────────────────────────────
function previewPlan(){
  return !RACE.started&&!raceIsStarted()&&CRS.activeMark===0&&PLAN.result;
}
function startTargetPoint(){
  // Freeze the selected start at analysis, including a GPS or custom scenario.
  return previewPlan()?.origin || planStartPoint();
}
function startPostInstructionFromTarget(tgt){
  if(!tgt||RACE.started||!CRS.wpts.length)return null;
  const path=ACTIVE_RACE_SOLUTION?.path;
  if(!path?.length||haversine(tgt.lat,tgt.lon,path[0].lat,path[0].lon)>1)return null;
  const board=path[1];
  if(!Number.isFinite(board.helm))return null;
  return {hdg:board.helm,tack:board.boardSide,spd:path.meta.avgVmg,path};
}
// Match the two-metre minimum used by the core line analysis.
function usableLine(a,b){
  return !!(a&&b&&TacticianCore.distanceMeters(a,b)>=2);
}
function startMetrics(){
  if(!usableLine(CRS.pinA,CRS.pinB))return null;
  const tgt=startTargetPoint();
  if(!tgt||NAV.lat===null||NAV.lon===null)return null;
  const brgToStart=brng(NAV.lat,NAV.lon,tgt.lat,tgt.lon);
  const polarSpd=WIND.twd!==null?pBSP(angDiff(WIND.twd,brgToStart),WIND.tws||10):null;
  const metrics=TacticianCore.legacyStartMetrics({
    navigation:{...NAV,hdg:NAV.cog},wind:WIND,course:CRS,race:RACE,target:tgt,polarSpeedKnots:polarSpd,nowMs:Date.now()
  });
  if(!metrics)return null;
  // SOG belongs with COG. A stalled or receding boat has no measured ETA.
  if(!Number.isFinite(NAV.cog)||metrics.closingMS<=0.15||metrics.distM<=NAV.gpsAcc){
    metrics.ttl=null;metrics.burn=null;
  }
  const post=startPostInstructionFromTarget(tgt);
  return {...metrics,post,trust:currentRecommendationTrust()};
}
// ── WIND ANALYSIS ─────────────────────────────────────────
function shiftDeg(){
  const h=WIND.hist;if(h.length<4)return 0;
  const av=a=>TacticianCore.circularMean(a.map(e=>e.twd));
  return angDiff(av(h.slice(0,3)),av(h.slice(-3)))??0;
}
function shiftNote(){
  const d=shiftDeg();if(Math.abs(d)<2)return'STEADY';
  // Display wind shift only. Do not issue a tack/gybe command from wind-history
  // text; routeFirstInstruction owns maneuver commands.
  return d<0?'LEFT SHIFT':'RIGHT SHIFT';
}
function windTrend(){
  const h=WIND.hist;if(h.length<3)return{t:'NO DATA',d:0};
  const n=h.length;let sx=0,sy=0,sxy=0,sx2=0;
  let unwrapped=h[0].twd;
  for(let i=0;i<n;i++){
    if(i)unwrapped+=angDiff(h[i-1].twd,h[i].twd);
    sx+=i;sy+=unwrapped;sxy+=i*unwrapped;sx2+=i*i;
  }
  const slope=(n*sxy-sx*sy)/(n*sx2-sx*sx)||0,deg=slope*(n-1);
  if(Math.abs(deg)<1.5)return{t:'STEADY',d:0};
  return{t:deg<0?'LEFT':'RIGHT',d:Math.abs(deg).toFixed(1)};
}

// ── XTE ──────────────────────────────────────────────────
function computeXTE(){
  const tgt=activeMark();if(!tgt||NAV.lat===null)return null;
  const i=CRS.activeMark;
  const prev=i>0?CRS.wpts[i-1]:(CRS.pinA?midLL(CRS.pinA,CRS.pinB):null);
  if(!prev)return null;
  const A=ll2xy(prev,tgt),B=ll2xy(prev,{lat:NAV.lat,lon:NAV.lon});
  const len=Math.hypot(A.x,A.y);if(len<10)return 0;
  return(A.x*B.y-A.y*B.x)/len;
}

// ── MARK / COURSE ─────────────────────────────────────────
function onFinishLeg(){
  return CRS.wpts.length>0&&CRS.activeMark===CRS.wpts.length&&!!finishGateEnds();
}
function activeMark(){
  if(RACE.finishedAt)return null;
  return onFinishLeg()?finishTarget():CRS.wpts[CRS.activeMark]||null;
}
function distToMark(){const t=activeMark();if(!t||NAV.lat===null)return Infinity;return haversine(NAV.lat,NAV.lon,t.lat,t.lon);}
function liveFix(){
  return NAV.lat!=null&&NAV.lon!=null&&NAV.gpsAt&&Date.now()-NAV.gpsAt<=15000&&
    Number.isFinite(NAV.gpsAcc)&&NAV.gpsAcc<=25;
}
function updateRoundControl(){
  const tm=activeMark(),finish=onFinishLeg(),done=RACE.finishedAt;
  const d=liveFix()?distToMark():Infinity;
  const btn=G('maBtnV');
  G('markAdv').className='mark-adv '+(done?'done':d<=30?'zone':d<=200?'near':'far');
  G('maDistV').textContent=done?elapsedTime(done):!tm?'—':!isFinite(d)?'No fix':
    d<1000?Math.round(d)+' m':(d/1852).toFixed(2)+' nm';
  const side=tm?.rounding||'port';
  G('maLblV').textContent=done?'FINISHED':!tm?'NO MARK':finish?'FINISH LINE':
    tm.label+(side==='none'?'':' · LEAVE '+(side==='stbd'?'STBD':'PORT'));
  G('maHintV').textContent=done?'Elapsed from gun':!tm?'Add marks in Course':finish?'Tap after crossing':
    'Mark '+(CRS.activeMark+1)+' of '+CRS.wpts.length+(RACE.started?' · tap after rounding':' · direct from boat');
  btn.textContent=done?'RESULTS':!tm?'COURSE':!RACE.started?(RACE.on?'WAIT FOR GO':'START NOW'):finish?'FINISH':'ROUNDED →';
  btn.disabled=!!(tm&&RACE.on&&!RACE.started);
  G('undoRound').hidden=!RACE.splits?.length&&!done;
}
// ── Race phase helper ──────────────────────────────────────────
function raceIsStarted(){return RACE.on&&RACE.epoch&&Date.now()>=RACE.epoch;}

// Course setup is a transaction. Draft taps may be drawn immediately, but
// they do not become the active race course (or trigger routing) until Set
// Course. Cancel, mode changes, and iOS suspension restore the prior course.
let COURSE_EDIT=null;
let courseRecomputeTimer=null;
function cloneCourseState(){
  return JSON.parse(JSON.stringify({pinA:CRS.pinA,pinB:CRS.pinB,finA:CRS.finA,finB:CRS.finB,wpts:CRS.wpts,activeMark:CRS.activeMark,tackDur:CRS.tackDur}));
}
function applyCourseState(c){
  if(!c)return;
  CRS.pinA=c.pinA||null;CRS.pinB=c.pinB||null;CRS.finA=c.finA||null;CRS.finB=c.finB||null;
  CRS.wpts=Array.isArray(c.wpts)?JSON.parse(JSON.stringify(c.wpts)):[];
  CRS.activeMark=Number.isInteger(c.activeMark)?c.activeMark:(CRS.wpts.length?0:-1);
  CRS.tackDur=Number(c.tackDur)||20;
}
function setCourseField(id,value,digits=6){
  const el=G(id);if(!el)return;
  const n=(value===null||value===undefined||value===false||value==='')?null:Number(value);
  el.value=Number.isFinite(n)?n.toFixed(digits):'';
}
function syncCourseFormFromState(){
  setCourseField('cALat',CRS.pinA&&CRS.pinA.lat);setCourseField('cALon',CRS.pinA&&CRS.pinA.lon);
  setCourseField('cBLat',CRS.pinB&&CRS.pinB.lat);setCourseField('cBLon',CRS.pinB&&CRS.pinB.lon);
  if(G('cTackDur'))G('cTackDur').value=CRS.tackDur||20;
  const custom=!!(CRS.finA&&CRS.finB);
  if(G('finMode'))G('finMode').value=custom?'custom':'start';
  setCourseField('cFALat',custom&&CRS.finA.lat);setCourseField('cFALon',custom&&CRS.finA.lon);
  setCourseField('cFBLat',custom&&CRS.finB.lat);setCourseField('cFBLon',custom&&CRS.finB.lon);
  toggleFinCustom();renderWptList();
}
function beginCourseEdit(){
  if(!COURSE_EDIT){
    const panel=G('sensorPanel');
    COURSE_EDIT={snapshot:cloneCourseState(),previousMode:appMode,sensorPanelWasOpen:!!(panel&&panel.style.display==='flex')};
  }
  syncCourseFormFromState();
}
function courseMutation({recompute=false}={}){
  dirty=true;
  if(COURSE_EDIT)return;
  saveState();if(recompute)refreshOptPath();
}
function restoreCourseAuxPanel(session){
  const panel=G('sensorPanel');
  if(panel&&session&&session.sensorPanelWasOpen)panel.style.display='flex';
}
function discardCourseEdit({silent=false,restoreMode=true}={}){
  if(!COURSE_EDIT)return;
  const session=COURSE_EDIT;COURSE_EDIT=null;
  applyCourseState(session.snapshot);syncCourseFormFromState();
  G('mCourse')&&G('mCourse').classList.remove('open');
  if(restoreMode&&appMode!==session.previousMode)setMode(session.previousMode,true);
  restoreCourseAuxPanel(session);dirty=true;
  if(!silent)toast('Course changes discarded');
}
function cancelCourseEdit(){
  if(mapPlacement)cancelMapPlacement({restoreMode:false,silent:true});
  discardCourseEdit();
}
function scheduleCourseRecompute(reason='course-set'){
  clearTimeout(courseRecomputeTimer);
  courseRecomputeTimer=setTimeout(()=>{if(!COURSE_EDIT){refreshOptPath();dirty=true;}},60);
}

function refreshLeg(){
  RACE.reviewSeg=null;
  ACTIVE_RACE_SOLUTION=null;
  optPath=[];
  refreshOptPath();
  updateRoundControl();
  dirty=true;
  saveState();
}
function advanceMark(){
  if(COURSE_EDIT||mapPlacement)return;
  if(RACE.finishedAt)return showResults();
  const tm=activeMark();
  if(!tm)return openModal('mCourse');
  if(!RACE.started)return RACE.on?undefined:startGun(true);
  if(Date.now()-(RACE.lastTap||0)<500)return;
  RACE.lastTap=Date.now();
  if(onFinishLeg()){
    RACE.finishedAt=Date.now();
    RACE.on=false;
    clearInterval(gunInt);gunInt=null;
    G('gunBar').className='gun-bar';
    G('btnTimer').classList.remove('on');
    refreshLeg();
    showResults();
    return;
  }
  if(!finishGateEnds())return toast('Set both line ends in Course');
  RACE.splits.push({index:CRS.activeMark,label:tm.label,at:Date.now()});
  CRS.activeMark++;
  refreshLeg();
}
function undoRound(){
  closeModal('mResults');
  RACE.lastTap=0;
  if(RACE.finishedAt){
    RACE.finishedAt=null;
    RACE.on=true;
    resumeClock();
  }else{
    const last=RACE.splits.pop();
    if(!last)return;
    CRS.activeMark=last.index;
  }
  refreshLeg();
}
function elapsedTime(at){
  const secs=Math.max(0,Math.floor((at-RACE.epoch)/1000));
  return fmtT(secs);
}
function showResults(){
  const list=G('splitList');
  list.replaceChildren();
  const events=[...RACE.splits,{label:'Finish',at:RACE.finishedAt}];
  let previous=RACE.epoch;
  for(const event of events){
    const row=list.insertRow();
    for(const value of [event.label,fmtT(Math.floor((event.at-previous)/1000)),elapsedTime(event.at)])
      row.insertCell().textContent=value;
    previous=event.at;
  }
  openModal('mResults');
}
function saveCourse(){
  return safeRun('saveCourse',()=>{
    const v=id=>{const n=parseFloat(G(id).value);return isNaN(n)?null:n;};
    const aL=v('cALat'),aO=v('cALon'),bL=v('cBLat'),bO=v('cBLon');
    if(aL==null||aO==null||bL==null||bO==null){toast('Need both start pins');return;}
    CRS.pinA={lat:aL,lon:aO};CRS.pinB={lat:bL,lon:bO};
    CRS.tackDur=parseInt(G('cTackDur').value)||20;
    const fm=G('finMode').value;
    if(fm==='custom'){
      const fa=v('cFALat'),fo=v('cFALon'),fb=v('cFBLat'),fbo=v('cFBLon');
      if(fa==null||fo==null||fb==null||fbo==null){toast('Need both finish pins');return;}
      CRS.finA={lat:fa,lon:fo};CRS.finB={lat:fb,lon:fbo};
    }
    else{CRS.finA=null;CRS.finB=null;}
    if(CRS.wpts.length>0&&CRS.activeMark<0)CRS.activeMark=0;
    if(!NAV.lat){const m=midLL(CRS.pinA,CRS.pinB);NAV.lat=m.lat-0.005;NAV.lon=m.lon;}
    const session=COURSE_EDIT;COURSE_EDIT=null;
    closeModal('mCourse');restoreCourseAuxPanel(session);toast('Course saved · updating route');dirty=true;saveState();scheduleCourseRecompute();
  });
}
function gpsToPin(w){if(!liveFix()){toast(sensorsOn?'Waiting for GPS fix…':'Tap Sensors first');return;}const id=w==='A'?['cALat','cALon']:['cBLat','cBLon'];G(id[0]).value=NAV.lat.toFixed(6);G(id[1]).value=NAV.lon.toFixed(6);toast('GPS → Pin '+w);}
function clearLine(){CRS.pinA=null;CRS.pinB=null;G('cALat').value='';G('cALon').value='';G('cBLat').value='';G('cBLon').value='';toast('Line cleared');courseMutation({recompute:true});}
function addWpt(){const lbl=G('wLbl').value.trim()||`${CRS.wpts.length+1}`,lat=parseFloat(G('wLat').value),lon=parseFloat(G('wLon').value);if(!courseV2ValidLat(lat)||!courseV2ValidLon(lon)){toast('Check latitude and longitude');return;}CRS.wpts.push({label:lbl,lat,lon,rounding:'port'});if(CRS.activeMark<0)CRS.activeMark=0;['wLbl','wLat','wLon'].forEach(id=>G(id).value='');renderWptList();courseMutation();toast(`Mark ${lbl} added`);}
function gpsToWpt(){if(!liveFix()){toast(sensorsOn?'Waiting for GPS fix…':'Tap Sensors first');return;}G('wLat').value=NAV.lat.toFixed(6);G('wLon').value=NAV.lon.toFixed(6);toast('GPS loaded');}
function clearWpts(){CRS.wpts=[];CRS.activeMark=-1;renderWptList();courseMutation();toast('Marks cleared');}
function toggleRnd(i){const r=CRS.wpts[i].rounding;CRS.wpts[i].rounding=r==='port'?'stbd':r==='stbd'?'none':'port';renderWptList();courseMutation();}
function deleteWpt(i){CRS.wpts.splice(i,1);if(CRS.activeMark>=CRS.wpts.length)CRS.activeMark=CRS.wpts.length-1;renderWptList();courseMutation();}
function duplicateWpt(i){
  const w=CRS.wpts[i];if(!w)return;
  CRS.wpts.push({label:w.label,lat:w.lat,lon:w.lon,rounding:w.rounding||'port',reuseOf:i});
  renderWptList();courseMutation({recompute:true});toast('Added another visit to '+w.label);
}

function setActiveMark(i){CRS.activeMark=i;renderWptList();courseMutation({recompute:true});toast('Active mark → '+CRS.wpts[i].label);}
function renderWptList(){const el=G('wptList');el.innerHTML='';
if(CRS.wpts.length>0){const hint=document.createElement('div');hint.style.cssText='font-family:var(--mono);font-size:8px;color:var(--muted);margin-bottom:6px;letter-spacing:0.08em';hint.textContent='TAP ROW TO SET ACTIVE MARK';el.appendChild(hint);}
CRS.wpts.forEach((w,i)=>{const d=document.createElement('div');d.className='wpt-item'+(i===CRS.activeMark?' cur':'');
d.innerHTML=`<span class="wpt-seq">${i+1}</span><span class="wpt-lab">${w.label}</span><span class="wpt-co">${w.lat.toFixed(4)}, ${w.lon.toFixed(4)}</span><button class="wpt-copy" onclick="event.stopPropagation();duplicateWpt(${i})">USE AGAIN</button><button class="wpt-rnd ${w.rounding}" onclick="event.stopPropagation();toggleRnd(${i})">${w.rounding.toUpperCase()}</button><button class="wpt-del" onclick="event.stopPropagation();deleteWpt(${i})">&#x2715;</button>`;
d.onclick=()=>setActiveMark(i);el.appendChild(d);});
}
function toggleFinCustom(){G('finCustom').style.display=G('finMode').value==='custom'?'block':'none';}

// ── DEMO ──────────────────────────────────────────────────
let practicing=false;
function enterPractice(){
  if(RACE.on||RACE.finishedAt||TELEM.active){toast('Reset race and stop recording first');return false;}
  if(COURSE_EDIT)cancelCourseEdit();
  if(sensorsOn)stopSensors();
  practicing=true;
  invalidateBrief();
  G('exitPractice').hidden=false;
  return true;
}
function practiceRace(){
  if(RACE.on||RACE.finishedAt||TELEM.active)return toast('Reset race and stop recording first');
  loadLR();
  startDemo();
  startGun(true);
}
function loadLR(){
  if(!enterPractice())return;

  // Little River Inlet sausage course — wind 215°
  G('dLat').value='33.840754';G('dLon').value='-78.607820';
  G('dHdg').value='257';G('dSog').value='4.8';
  G('dTwd').value='215';G('dTws').value='12';
  CRS.pinA={lat:33.8422,lon:-78.6103};
  CRS.pinB={lat:33.8393,lon:-78.6054};
  CRS.wpts=[{label:'1',lat:33.8271,lon:-78.6193,rounding:'port'}];
  CRS.finA=null;CRS.finB=null;CRS.activeMark=0;CRS.tackDur=20;
  syncCourseFormFromState();courseMutation({recompute:true});toast('Little River sausage loaded — tap Start Demo');
}
function startDemo(){
  if(!enterPractice())return;
  if(demoInt)clearInterval(demoInt);
  const lat=parseFloat(G('dLat').value)||33.8615;
  const lon=parseFloat(G('dLon').value)||-78.9810;
  const hdg=parseFloat(G('dHdg').value)||340;
  const sog=parseFloat(G('dSog').value)||4.8;
  const twd=parseFloat(G('dTwd').value)||215;
  const tws=parseFloat(G('dTws').value)||12;
  const anim=G('dAnim').value==='1';
  NAV.lat=lat;NAV.lon=lon;NAV.hdg=hdg;NAV.cog=hdg;NAV.sog=sog;NAV.track=[];NAV.gpsAcc=3;NAV.gpsAt=Date.now();NAV.headingAt=Date.now();
  kfH.x=hdg;kfS.x=sog;
  setWind(twd,tws,'Demo');
  if(!Object.keys(polarTable).length){G('polarPreset').value='hobie18';loadPolarPreset();commitPolar();}
  ['pGPS','pHDG','pWND'].forEach(p=>pill(p,'ok'));
  if(CRS.wpts.length>0&&CRS.activeMark<0)CRS.activeMark=0;
  VIEW.locked=false;demoT=0;
  if(anim){
    demoInt=setInterval(()=>{
      demoT+=0.02;
      NAV.hdg=kfH.update(hdg+Math.sin(demoT)*8);
      NAV.lat+=0.0000085+Math.cos(demoT*0.3)*0.000002;
      NAV.lon+=Math.sin(demoT*0.5)*0.000004;
      NAV.sog=kfS.update(sog+Math.sin(demoT)*0.6);
      NAV.gpsAt=Date.now();NAV.headingAt=Date.now();WIND.observedAt=Date.now();
      const rt=twd+Math.sin(demoT*0.12)*7;
      WIND.twd=kfW.update(rt);WIND.tws=tws+Math.sin(demoT*0.2)*1.5;
      WIND.hist.push({t:Date.now(),twd:rt,tws:WIND.tws});
      if(WIND.hist.length>30)WIND.hist.shift();
      NAV.track.push({lat:NAV.lat,lon:NAV.lon,t:Date.now()});
      if(NAV.track.length>300)NAV.track.shift();
      dirty=true;
    },200);
  }
  closeModal('mDemo');refreshOptPath();dirty=true;
  toast(anim?'Demo running':'Demo — fixed position');
}

// ── TELEMETRY ENGINE v08.46 ───────────────────────────────
function telemSyncButtons(){
  const tb=G('telemTogBtn');
  if(tb){
    tb.textContent=TELEM.active?('STOP '+String(TELEM.logMode||'dev').toUpperCase()+' LOG'):'START DEV LOG';
    tb.className=TELEM.active?'mbtn amb':'mbtn sec';
  }
  G('btnTelem')&&G('btnTelem').classList.toggle('on',!!TELEM.active);
}
function toggleTelem(){
  if(TELEM.active)telemStop();
  else telemStart('dev');
}
function openTelemModal(){
  // v08.54: Data tab rewrite. No hidden canvas, no table redraw, no map touch shielding.
  // Open the panel and do one lightweight text render only.
  const modal=G('mTelem');
  if(modal)modal.classList.add('open');
  try{renderTelemModal();}
  catch(err){console.error('Data panel render failed',err);toast('Data panel opened');}
}
function telemStart(mode='dev'){
  mode=(mode==='race')?'race':'dev';
  if(TELEM.active && TELEM.logMode===mode){toast(String(mode).toUpperCase()+' telemetry already running');return;}
  TELEM.active=true;
  TELEM.logMode=mode;
  TELEM.startTime=Date.now();
  TELEM.samples=[];
  TELEM.lastSample=null;
  TELEM._lastLogAt=0;
  TELEM._lastEvent={lat:null,lon:null,twd:null,tws:null,solution:null,mark:null,tack:null,hdg:null};
  TELEM.stats={heartbeat:0,start:0,movement:0,wind_change:0,replan:0,mark_change:0,tack_change:0,heading_change:0,manual:0};
  TELEM.meta={
    schema:'TACTICIAN_TELEMETRY_V3',
    appVersion:'v08.58 racerecorder-leakfix',
    logMode:mode,
    startTime:new Date().toISOString(),
    samplePolicy:mode==='dev'?'1 Hz heartbeat, no movement threshold':'event driven plus 5 second heartbeat',
    notes:'Race Recorder export: observe/analyze only; not used for adaptive routing control.',
    race: (typeof raceRecorderMeta==='function'?raceRecorderMeta():null),
    session_id: (typeof RECORDER!=='undefined'?RECORDER.sessionId:null),
    wind:{twd:WIND.twd,tws:WIND.tws,fetchedAt:WIND.fetchedAt,src:WIND.src||null},
    current:{set:Number(G('pCurrSet')&&G('pCurrSet').value)||0,drift:Number(G('pCurrDrift')&&G('pCurrDrift').value)||0},
    settings:{leeway:Number(G('pLeeway')&&G('pLeeway').value)||0,tackSec:Number(G('pTackSec')&&G('pTackSec').value)||CRS.tackDur,gybeSec:Number(G('pGybeSec')&&G('pGybeSec').value)||12},
    imu:{calibrated:IMU_CAL.calibrated,calibration:{alpha:IMU_CAL.alpha,beta:IMU_CAL.beta,gamma:IMU_CAL.gamma}},
    course:{
      pinA:CRS.pinA,pinB:CRS.pinB,
      wpts:CRS.wpts.map(w=>({label:w.label,lat:w.lat,lon:w.lon,rounding:w.rounding})),
      finA:CRS.finA,finB:CRS.finB,
      optStart:PLAN&&PLAN.optStart?PLAN.optStart:null,
      optFinish:PLAN&&PLAN.optFinish?PLAN.optFinish:null
    }
  };
  telemSyncButtons();
  telemSample('start',true);
  renderTelemModal();
  toast(String(mode).toUpperCase()+' telemetry recording');
}
function telemStop(){
  if(!TELEM.active)return;
  telemSample('manual',true);
  TELEM.active=false;
  telemSyncButtons();
  renderTelemModal();
  toast('Telemetry stopped');
}
function telemClear(){
  if(TELEM.samples.length>0){toast('Tap Clear again to confirm');if(!TELEM._clearPending){TELEM._clearPending=true;setTimeout(()=>TELEM._clearPending=false,3000);return;}TELEM._clearPending=false;}
  TELEM.samples=[];TELEM.startTime=null;TELEM.active=false;TELEM.lastSample=null;TELEM.stats={};TELEM._lastLogAt=0;
  telemSyncButtons();renderTelemModal();toast('Log cleared');
}
function telemReason(now, sol, instr){
  if(!TELEM._lastLogAt)return 'start';
  const last=TELEM._lastEvent||{};
  const mode=TELEM.logMode||'dev';
  const heartbeatMs=mode==='dev'?1000:5000;
  const moved=(last.lat!=null&&last.lon!=null&&NAV.lat!=null&&NAV.lon!=null)?haversine(last.lat,last.lon,NAV.lat,NAV.lon):0;
  const windDelta=(last.twd!=null&&WIND.twd!=null)?Math.abs(angDiff(last.twd,WIND.twd)):0;
  const windSpdDelta=(last.tws!=null&&WIND.tws!=null)?Math.abs(last.tws-WIND.tws):0;
  const solId=sol?sol.id:null;
  const tack=instr?(instr.side||instr.action||null):null;
  const mark=CRS.activeMark;
  const hdgDelta=(last.hdg!=null&&NAV.hdg!=null)?Math.abs(angDiff(last.hdg,NAV.hdg)):0;
  if(mode==='race'){
    if(solId!=null&&last.solution!=null&&solId!==last.solution)return 'replan';
    if(mark!==last.mark)return 'mark_change';
    if(tack&&last.tack&&tack!==last.tack)return 'tack_change';
    if(moved>5)return 'movement';
    if(windDelta>3||windSpdDelta>0.5)return 'wind_change';
    if(hdgDelta>10)return 'heading_change';
  }
  return (now-TELEM._lastLogAt>=heartbeatMs)?'heartbeat':null;
}
function buildTelemetrySample(reason){
  const now=Date.now();
  const tac=(typeof tactics==='function')?tactics():null;
  const instr=(typeof routeFirstInstruction==='function')?routeFirstInstruction():null;
  const sol=ACTIVE_RACE_SOLUTION || (instr&&instr.solution) || null;
  const windAgeSec=WIND.fetchedAt?Math.round((now-WIND.fetchedAt)/1000):null;
  const targetCTS=instr?instr.hdg:(tac?tac.bestHdg:null);
  const targetTWA=(WIND.twd!=null&&targetCTS!=null)?Math.abs(angDiff(WIND.twd,targetCTS)):null;
  const actualTWA=(WIND.twd!=null&&NAV.hdg!=null)?angDiff(WIND.twd,NAV.hdg):null;
  const polarOnTarget=targetTWA!=null?pBSP(targetTWA,WIND.tws||10):0;
  const polarOnActual=actualTWA!=null?pBSP(Math.abs(actualTWA),WIND.tws||10):0;
  const movingNow=(NAV.sog||0)>=0.5;
  const perfVsTarget=(movingNow&&polarOnTarget>0.1)?Math.round((NAV.sog||0)/polarOnTarget*100):null;
  const perfVsActual=(movingNow&&polarOnActual>0.1)?Math.round((NAV.sog||0)/polarOnActual*100):null;
  const activeBrg=(NAV.lat!=null&&NAV.lon!=null&&CRS.activeMark>=0&&CRS.wpts[CRS.activeMark])?brng(NAV.lat,NAV.lon,CRS.wpts[CRS.activeMark].lat,CRS.wpts[CRS.activeMark].lon):null;
  const vmgActual=(movingNow&&NAV.cog!=null&&activeBrg!=null)?(NAV.sog||0)*Math.cos(angDiff(activeBrg,NAV.cog)*Math.PI/180):0;
  const avgG=imuAccBuf.length?imuAccBuf.reduce((a,b)=>a+b,0)/imuAccBuf.length:null;
  const dMark=(NAV.lat!=null&&CRS.activeMark>=0&&typeof distToMark==='function')?distToMark():null;
  const xteVal=(NAV.lat!=null&&typeof computeXTE==='function')?computeXTE():null;
  const currSet=Number(G('pCurrSet')&&G('pCurrSet').value)||0;
  const currDrift=Number(G('pCurrDrift')&&G('pCurrDrift').value)||0;
  const gpsValid=(NAV.lat!=null&&NAV.lon!=null&&(NAV.gpsAcc==null||NAV.gpsAcc<100));
  const moving=(NAV.sog||0)>=0.5;
  const activePathPoints=sol&&sol.path?sol.path.length:(optPath?optPath.length:null);
  return {
    t:now,iso:new Date(now).toISOString(),session_id:(typeof RECORDER!=='undefined'?RECORDER.sessionId:null),elapsed:TELEM.startTime?Math.round((now-TELEM.startTime)/1000):0,
    log_mode:TELEM.logMode||'dev',mode:appMode,sample_reason:reason,
    gps_valid:!!gpsValid,moving:!!moving,
    lat:NAV.lat,lon:NAV.lon,
    gps_accuracy_m:NAV.gpsAcc!=null?parseFloat(NAV.gpsAcc.toFixed(1)):null,
    gps_alt_m:NAV.gpsAlt!=null?parseFloat(NAV.gpsAlt.toFixed(1)):null,
    sog:parseFloat((NAV.sog||0).toFixed(2)),
    cog:NAV.cog!=null?Math.round(NAV.cog):null,
    gps_speed_raw_kt:NAV.gpsSpeedRaw!=null?parseFloat(NAV.gpsSpeedRaw.toFixed(2)):null,
    gps_heading_raw:NAV.gpsHeadingRaw!=null?Math.round(NAV.gpsHeadingRaw):null,
    hdg:NAV.hdg!=null?Math.round(NAV.hdg):null,
    twd:WIND.twd!=null?Math.round(WIND.twd):null,
    tws:WIND.tws!=null?parseFloat(WIND.tws.toFixed(1)):null,
    wind_age_s:windAgeSec,wind_stale:typeof isWindStale==='function'?!!isWindStale():false,
    twa_actual:actualTWA!=null?Math.round(actualTWA):null,
    twa_actual_abs:actualTWA!=null?Math.abs(Math.round(actualTWA)):null,
    target_cts:targetCTS!=null?Math.round(targetCTS):null,
    target_twa:targetTWA!=null?Math.round(targetTWA):null,
    current_set:currSet,current_drift:currDrift,
    polar_bsp_target:parseFloat((polarOnTarget||0).toFixed(2)),
    polar_bsp_actual:parseFloat((polarOnActual||0).toFixed(2)),
    perf_pct_target:perfVsTarget,perf_pct_actual:perfVsActual,eff_pct:perfVsActual,
    vmg_predicted:tac&&tac.bestVMG!=null?parseFloat(tac.bestVMG.toFixed(2)):null,
    vmg_actual:parseFloat(vmgActual.toFixed(2)),
    vmg:tac&&tac.bestVMG!=null?parseFloat(tac.bestVMG.toFixed(2)):null,
    xte:xteVal!=null?parseFloat(xteVal.toFixed(1)):null,
    dist_to_mark_m:dMark!=null?Math.round(dMark):null,
    mark:CRS.activeMark>=0&&CRS.wpts[CRS.activeMark]?CRS.wpts[CRS.activeMark].label:null,
    mark_index:CRS.activeMark,
    leg:tac?tac.leg:(instr?instr.leg:null),
    tack_state:instr?(instr.side||null):(tac?(tac.best||null):null),
    route_action:instr?(instr.action||null):null,
    replan:!!(sol&&sol.replanReason===reason),
    replan_reason:sol?(sol.replanReason||sol.lastReplanDecision||null):null,
    replan_decision:sol?(sol.lastReplanDecision||null):null,
    active_solution_id:sol?sol.id:null,
    active_solution_reason:sol?sol.reason:null,
    active_solution_origin:sol&&sol.origin?sol.origin.mode:null,
    active_solution_eta_s:sol&&sol.totalEtaSec?Math.round(sol.totalEtaSec):null,
    active_path_points:activePathPoints,
    roll:typeof imuRoll==='function'&&imuRoll()!=null?parseFloat(imuRoll().toFixed(1)):null,
    pitch:typeof imuPitch==='function'&&imuPitch()!=null?parseFloat(imuPitch().toFixed(1)):null,
    imu_alpha:IMU_CUR.alpha!=null?parseFloat(IMU_CUR.alpha.toFixed(1)):null,
    imu_beta:IMU_CUR.beta!=null?parseFloat(IMU_CUR.beta.toFixed(1)):null,
    imu_gamma:IMU_CUR.gamma!=null?parseFloat(IMU_CUR.gamma.toFixed(1)):null,
    roll_rate:IMU_CUR.rollRate!=null?parseFloat(IMU_CUR.rollRate.toFixed(2)):null,
    pitch_rate:IMU_CUR.pitchRate!=null?parseFloat(IMU_CUR.pitchRate.toFixed(2)):null,
    peak_g:IMU_CUR.peakG!=null?parseFloat(IMU_CUR.peakG.toFixed(3)):null,
    avg_g:avgG!=null?parseFloat(avgG.toFixed(3)):null,
    imu_calibrated:!!IMU_CAL.calibrated
  };
}
function telemSample(reasonOverride=null,force=false){
  if(!TELEM.active)return;
  const now=Date.now();
  const instr=(typeof routeFirstInstruction==='function')?routeFirstInstruction():null;
  const sol=ACTIVE_RACE_SOLUTION || (instr&&instr.solution) || null;
  const reason=reasonOverride || telemReason(now,sol,instr);
  if(!force&&!reason)return;
  const sample=buildTelemetrySample(reason||'manual');
  TELEM.samples.push(sample);
  // v08.58 LEAK FIX: cap live telemetry buffer. Unbounded growth (1/sec) was
  // the root cause of progressive freezing — render trail, stats, and export
  // all do full scans. ~3600 = 1hr of heartbeat. Tune to expected race length.
  if(TELEM.samples.length>TELEM_MAX_SAMPLES){
    TELEM.samples.splice(0,TELEM.samples.length-TELEM_MAX_SAMPLES);
  }
  TELEM.lastSample=sample;
  TELEM._lastLogAt=now;
  TELEM._lastEvent={lat:NAV.lat,lon:NAV.lon,twd:WIND.twd,tws:WIND.tws,solution:sample.active_solution_id,mark:CRS.activeMark,tack:sample.tack_state||sample.route_action,hdg:NAV.hdg};
  if(!TELEM.stats)TELEM.stats={};
  TELEM.stats[sample.sample_reason]=(TELEM.stats[sample.sample_reason]||0)+1;
  IMU_CUR.peakG=0;imuAccBuf=[];
  /* v08.55 no live data-panel rendering on heartbeat */
  dirty=true;
}
setInterval(()=>telemSample(),1000);

function telemSetY(y){TELEM.yAxis=y;}
function telemStats(){
  const s=TELEM.samples||[];
  const n=s.length;
  const sog=s.map(p=>p.sog).filter(v=>v!=null);
  const eff=s.map(p=>p.perf_pct_actual!=null?p.perf_pct_actual:p.eff_pct).filter(v=>v!=null);
  const avg=a=>a.length?a.reduce((x,y)=>x+y,0)/a.length:null;
  const set=(id,val)=>{const e=G(id);if(e)e.textContent=val;};
  set('tsCnt',n);
  set('tsAvgSOG',avg(sog)!=null?avg(sog).toFixed(1):'--');
  set('tsAvgEff',avg(eff)!=null?Math.round(avg(eff))+'%':'--%');
  set('tsMaxSOG',sog.length?sog.reduce((m,v)=>v>m?v:m,-Infinity).toFixed(1):'--');
  let dist=0;
  for(let i=1;i<s.length;i++)if(s[i-1].lat!=null&&s[i].lat!=null)dist+=haversine(s[i-1].lat,s[i-1].lon,s[i].lat,s[i].lon);
  set('tsDist',dist?(dist/1852).toFixed(2):'--');
  const elapsed=TELEM.startTime?Math.round((Date.now()-TELEM.startTime)/1000):0;
  set('tsElapsed',elapsed?fmtDur(elapsed):'--');
  const status=G('telemStatus');
  if(status){
    const mode=(TELEM.logMode||'dev').toUpperCase();
    const counts=TELEM.stats||{};
    status.innerHTML=`LOGGER <b>${TELEM.active?'ON':'OFF'}</b> · MODE <b>${TELEM.active?mode:'--'}</b> · Samples ${n} · heartbeat ${counts.heartbeat||0} · events ${(counts.movement||0)+(counts.wind_change||0)+(counts.replan||0)+(counts.mark_change||0)+(counts.tack_change||0)+(counts.heading_change||0)}`;
  }
  const last=G('telemLast');
  if(last){
    const p=TELEM.lastSample || (s.length?s[s.length-1]:null);
    if(!p)last.innerHTML='Last sample: <span>none yet</span>';
    else last.innerHTML=`Last sample <b>${new Date(p.t).toLocaleTimeString('en-US',{hour12:false})}</b> · reason <b>${p.sample_reason}</b> · GPS <b>${p.gps_valid?'VALID':'NO'}</b> · moving <b>${p.moving?'YES':'NO'}</b> · SOG <b>${p.sog}</b> · HDG <b>${p.hdg??'--'}</b> · wind age <b>${p.wind_age_s??'--'}s</b> · sol <b>${p.active_solution_id??'--'}</b> · replan <b>${p.replan?'YES':'NO'}</b> · <b>${p.replan_decision||p.replan_reason||'--'}</b>`;
  }
}
function renderTelemRecent(){
  const box=G('telemRecent');if(!box)return;
  const s=[...(TELEM.samples||[])].slice(-12).reverse();
  if(!s.length){box.innerHTML='<div class="data-empty">No data yet</div>';return;}
  box.innerHTML='';
  s.forEach(p=>{
    const t=new Date(p.t).toLocaleTimeString('en-US',{hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});
    const row=document.createElement('div');row.className='data-row';
    row.innerHTML=`<div>${t}</div><div class="muted">${p.sample_reason||'--'}</div><div>${p.hdg??'--'}°</div><div>${p.sog??'--'}kt</div><div>S${p.active_solution_id??'--'}</div>`;
    box.appendChild(row);
  });
}
function renderTelemModal(){telemStats();renderTelemRecent();}

// v08.55: Replace old Log modal with independent hard panel.
// It renders only on open/refresh/control actions, never every telemetry heartbeat.
function openTelemModal(){
  try{VIEW.drag=false;VIEW.tapMoved=false;VIEW.pd=null;suppressTap=false;}catch(e){}
  const p=G('hardDataPanel');
  if(p){p.classList.add('open');renderHardDataPanel();}
}
function closeDataPanel(){const p=G('hardDataPanel');if(p)p.classList.remove('open');}
function renderHardDataPanel(){
  try{renderRecorderPanel();}catch(e){}
  const s=TELEM.samples||[], n=s.length;
  const set=(id,val)=>{const e=G(id);if(e)e.textContent=val;};
  const sog=s.map(p=>p.sog).filter(v=>v!=null);
  const eff=s.map(p=>p.perf_pct_actual!=null?p.perf_pct_actual:p.eff_pct).filter(v=>v!=null);
  const avg=a=>a.length?a.reduce((x,y)=>x+y,0)/a.length:null;
  set('hdCnt',n); set('hdAvgSOG',avg(sog)!=null?avg(sog).toFixed(1):'--'); set('hdMaxSOG',sog.length?sog.reduce((m,v)=>v>m?v:m,-Infinity).toFixed(1):'--'); set('hdPerf',avg(eff)!=null?Math.round(avg(eff))+'%':'--%');
  let dist=0; for(let i=1;i<s.length;i++) if(s[i-1].lat!=null&&s[i].lat!=null) dist+=haversine(s[i-1].lat,s[i-1].lon,s[i].lat,s[i].lon);
  set('hdDist',dist?(dist/1852).toFixed(2):'--');
  const elapsed=TELEM.startTime?Math.round((Date.now()-TELEM.startTime)/1000):0; set('hdElapsed',elapsed?fmtDur(elapsed):'--');
  const st=G('hdStatus'); if(st){const c=TELEM.stats||{}; st.innerHTML=`LOGGER <b>${TELEM.active?'ON':'OFF'}</b> · MODE <b>${TELEM.active?String(TELEM.logMode||'dev').toUpperCase():'--'}</b> · Samples ${n} · heartbeat ${c.heartbeat||0} · events ${(c.movement||0)+(c.wind_change||0)+(c.replan||0)+(c.mark_change||0)+(c.tack_change||0)+(c.heading_change||0)}`;}
  const last=G('hdLast'); if(last){const q=TELEM.lastSample||(n?s[n-1]:null); last.innerHTML=q?`Last <b>${new Date(q.t).toLocaleTimeString('en-US',{hour12:false})}</b> · <b>${q.sample_reason}</b> · GPS <b>${q.gps_valid?'VALID':'NO'}</b> · moving <b>${q.moving?'YES':'NO'}</b> · SOG <b>${q.sog}</b> · HDG <b>${q.hdg??'--'}</b> · sol <b>${q.active_solution_id??'--'}</b> · replan <b>${q.replan?'YES':'NO'}</b>`:'Last sample: <span class="hd-muted">none</span>'; }
  const recent=G('hdRecent'); if(recent){const rows=s.slice(-12).reverse(); if(!rows.length)recent.innerHTML='<div class="hd-muted">No data yet</div>'; else recent.innerHTML=rows.map(q=>`<div class="hd-row"><div>${new Date(q.t).toLocaleTimeString('en-US',{hour12:false}).slice(0,8)}</div><div class="hd-muted">${q.sample_reason||'--'}</div><div>${q.hdg??'--'}°</div><div>${q.sog??'--'}kt</div><div>S${q.active_solution_id??'--'}</div></div>`).join('');}
}

function telemHeaders(){return ['iso','session_id','elapsed','log_mode','mode','sample_reason','gps_valid','moving','lat','lon','gps_accuracy_m','sog','cog','hdg','twd','tws','wind_age_s','wind_stale','twa_actual','twa_actual_abs','target_cts','target_twa','current_set','current_drift','polar_bsp_target','polar_bsp_actual','perf_pct_target','perf_pct_actual','vmg_predicted','vmg_actual','vmg','xte','dist_to_mark_m','mark','mark_index','leg','tack_state','route_action','replan','replan_reason','replan_decision','active_solution_id','active_solution_reason','active_solution_origin','active_solution_eta_s','active_path_points','roll','pitch','imu_alpha','imu_beta','imu_gamma','roll_rate','pitch_rate','peak_g','avg_g','imu_calibrated'];}
function csvCell(v){if(v==null)return '';const s=String(v);return /[",\n]/.test(s)?'"'+s.replace(/"/g,'""')+'"':s;}
function telemExportCSV(){
  if(!TELEM.samples.length){toast('No data to export');return;}
  const meta=TELEM.meta||{};const hdrs=telemHeaders();
  const rows=TELEM.samples.map(s=>hdrs.map(h=>csvCell(s[h])).join(','));
  const wpts=(meta.course&&meta.course.wpts||[]).map(w=>'# WPT '+w.label+': '+w.lat+','+w.lon+' '+w.rounding).join('\n');
  const csvHead='# TACTICIAN TELEMETRY '+(meta.startTime||'')+'\n# Schema: '+(meta.schema||'')+'\n# LogMode: '+(meta.logMode||'')+'\n# Wind: '+(meta.wind&&meta.wind.twd!=null?meta.wind.twd:'--')+'deg @ '+(meta.wind&&meta.wind.tws!=null?meta.wind.tws:'--')+'kt';
  const csv=csvHead+'\n'+wpts+'\n'+hdrs.join(',')+'\n'+rows.join('\n');
  dlFile('tactician_'+(meta.logMode||'log')+'_'+Date.now()+'.csv',csv,'text/csv');toast('CSV exported');
}
function telemExportJSON(){
  if(!TELEM.samples.length){toast('No data to export');return;}
  const out=JSON.stringify({meta:Object.assign({},TELEM.meta||{},{race:(typeof raceRecorderMeta==='function'?raceRecorderMeta():null),session_id:(typeof RECORDER!=='undefined'?RECORDER.sessionId:null)}),stats:TELEM.stats||{},schema:telemetrySchemaV3(),events:(typeof RECORDER!=='undefined'?RECORDER.events:[]),samples:TELEM.samples},null,2);
  dlFile('tactician_'+(TELEM.logMode||'log')+'_'+Date.now()+'.json',out,'application/json');toast('JSON exported');
}
function dlFile(name,data,type){
  const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([data],{type}));a.download=name;document.body.appendChild(a);a.click();setTimeout(()=>{URL.revokeObjectURL(a.href);a.remove();},1000);
}


// ── RACE RECORDER v08.57 ───────────────────────────────
const RECORDER_EVENTS_MAX=500;  // v08.58: cap event log
const RECORDER = {
  sessionId: (crypto && crypto.randomUUID) ? crypto.randomUUID() : ('sess_'+Date.now()+'_'+Math.random().toString(36).slice(2,8)),
  events: []
};
function recVal(id){const e=G(id);return e?e.value:'';}
function raceRecorderMeta(){
  return {
    session_id: RECORDER.sessionId,
    race_name: recVal('recRaceName'),
    boat: recVal('recBoat'),
    race_date: recVal('recRaceDate'),
    warning_time: recVal('recWarningTime'),
    expected_duration_hr: Number(recVal('recDurationHr'))||null,
    location: recVal('recLocation')
  };
}
function recorderEvent(type){
  const noteEl=G('recNoteText');
  const note=(noteEl&&noteEl.value)?noteEl.value.trim():'';
  const sample=TELEM.lastSample || (TELEM.samples&&TELEM.samples.length?TELEM.samples[TELEM.samples.length-1]:null);
  const ev={
    session_id:RECORDER.sessionId,
    t:Date.now(),
    iso:new Date().toISOString(),
    event:type,
    note:note||null,
    mode:appMode,
    active_mark:CRS.activeMark,
    mark:CRS.activeMark>=0&&CRS.wpts[CRS.activeMark]?CRS.wpts[CRS.activeMark].label:null,
    lat:NAV.lat, lon:NAV.lon,
    sog:NAV.sog, cog:NAV.cog, hdg:NAV.hdg,
    twd:WIND.twd, tws:WIND.tws,
    active_solution_id: sample?sample.active_solution_id:null
  };
  RECORDER.events.push(ev);
  // v08.58: cap recorder event log (low-frequency, but unbounded otherwise).
  if(RECORDER.events.length>RECORDER_EVENTS_MAX)RECORDER.events.splice(0,RECORDER.events.length-RECORDER_EVENTS_MAX);
  if(noteEl)noteEl.value='';
  if(TELEM.active){
    if(!TELEM.stats)TELEM.stats={};
    TELEM.stats['event_'+type]=(TELEM.stats['event_'+type]||0)+1;
    try{telemSample('event_'+type,true);}catch(e){console.error('event sample failed',e);}
  }
  renderHardDataPanel();
  toast(type.replace('_',' ')+' logged');
}
function renderRecorderPanel(){
  const sess=G('recSession');
  if(sess)sess.textContent='Session: '+RECORDER.sessionId+' · Events: '+RECORDER.events.length;
  const recent=G('recRecent');
  if(recent){
    const rows=RECORDER.events.slice(-8).reverse();
    if(!rows.length)recent.innerHTML='<div class="hd-muted">No events yet</div>';
    else recent.innerHTML=rows.map(e=>`<div class="rec-event-row"><div>${new Date(e.t).toLocaleTimeString('en-US',{hour12:false}).slice(0,8)}</div><div><span class="rec-pill">${e.event}</span> ${e.note||''}</div><div>${e.hdg!=null?Math.round(e.hdg)+'°':'--'} ${e.sog!=null?Number(e.sog).toFixed(1)+'kt':''}</div></div>`).join('');
  }
}

// ── MODE ──────────────────────────────────────────────────
function setMode(m,preserveTransient=false,persist=true){
  if(!preserveTransient&&mapPlacement)cancelMapPlacement({restoreMode:false,silent:true});
  if(!preserveTransient&&COURSE_EDIT)discardCourseEdit({silent:true,restoreMode:false});
  if(m!==appMode)expandMap(false);
  appMode=m;
  G('modeStart').classList.toggle('gone',m!=='start');
  G('modeRace').classList.toggle('gone',m!=='race');
  G('modePlan').classList.toggle('gone',m!=='plan');
  G('mBtnS').classList.toggle('on',m==='start');
  G('mBtnR').classList.toggle('on',m==='race');
  G('mBtnP')&&G('mBtnP').classList.toggle('on',m==='plan');
  if(m==='plan')updatePlanFetchStatus();
  dirty=true;if(persist&&!COURSE_EDIT)saveState();
}

// ── GUN ───────────────────────────────────────────────────
function selSeq(n){seqSel=n;['sq5','sq3','sq10','sq0'].forEach(id=>G(id).classList.remove('on'));const m={5:'sq5',3:'sq3',10:'sq10',0:'sq0'};if(m[n])G(m[n]).classList.add('on');G('customMinRow').style.display=n===0?'block':'none';}
function resumeClock(){
  clearInterval(gunInt);
  gunInt=setInterval(tickGun,200);
  G('btnTimer').classList.add('on');
  tickGun();
}
function confirmClockChange(label,action){
  closeModal('mTimer');closeModal('mResults');
  G('resetQuestion').textContent=label+'?';
  G('resetConfirm').textContent=label;
  G('resetConfirm').onclick=()=>{closeModal('mReset');action();};
  openModal('mReset');
}
function startGun(immediate=false,confirmed=false){
  const m=seqSel||Number(G('customMins').value);
  if(!immediate&&(!Number.isInteger(m)||m<1||m>60))return toast('Enter 1–60 whole minutes');
  if((RACE.on||RACE.finishedAt)&&!confirmed)return confirmClockChange('Replace timer',()=>startGun(immediate,true));
  Object.assign(RACE,{epoch:Date.now()+(immediate?0:m*60000),on:true,started:false,finishedAt:null,splits:[]});
  CRS.activeMark=CRS.wpts.length?0:-1;
  closeModal('mTimer');
  setMode('start');
  resumeClock();
  if(!immediate)refreshLeg();
}
function syncGun(){
  if(!RACE.on||RACE.started)return toast('Start a countdown first');
  const now=Date.now();
  RACE.epoch=now+Math.max(0,Math.round((RACE.epoch-now)/60000))*60000;
  closeModal('mTimer');tickGun();saveState();
}
function stopGun(confirmed=false){
  if(!confirmed)return confirmClockChange(RACE.started?'Reset race':'Cancel countdown',()=>stopGun(true));
  closeModal('mTimer');
  clearInterval(gunInt);gunInt=null;
  Object.assign(RACE,{on:false,epoch:null,started:false,finishedAt:null,splits:[]});
  CRS.activeMark=CRS.wpts.length?0:-1;
  G('gunBar').className='gun-bar';
  G('btnTimer').classList.remove('on');
  closeModal('mResults');
  setMode('start');refreshLeg();
}
function tickGun(){
  if(!RACE.on||!RACE.epoch)return;
  const now=Date.now(),rem=RACE.epoch-now,bar=G('gunBar');
  G('btnSync').hidden=rem<=0;
  if(rem<=0){
    if(!RACE.started){
      RACE.started=true;
      if(!COURSE_EDIT&&!mapPlacement)setMode('race');
      refreshLeg();
    }
    G('gunTime').textContent=elapsedTime(now);
    G('gunPhase').textContent=rem>-4000?'GO!':'ELAPSED';
    bar.className='gun-bar vis go';
    return;
  }
  const ts=Math.ceil(rem/1000);
  G('gunTime').textContent=fmtT(ts);
  G('gunPhase').textContent=ts<=10?'FINAL':'TO GUN';
  bar.className='gun-bar vis '+(ts<=60?'final':'prep');
  dirty=true;
}
G('btnSync').onclick=syncGun;

// ── SENSORS ───────────────────────────────────────────────
async function toggleSensors(){if(sensorsOn)stopSensors();else await startSensors();}
function openSensorsPanel(){
  // Toggle a small sensors panel instead of just toggling sensors
  const panel=G('sensorPanel');
  if(panel.style.display==='flex'){panel.style.display='none';panel.classList.remove('active');return;}
  panel.style.display='flex';
  updateSensorPanel();
}
let compassState='off',compassSession=0;
function hasHeading(){
  return Number.isFinite(NAV.hdg)&&!!NAV.headingAt&&Date.now()-NAV.headingAt<=10000;
}
function displayBearing(){
  return hasHeading()?NAV.hdg:liveFix()&&NAV.sog>0.5&&Number.isFinite(NAV.cog)?NAV.cog:null;
}
async function requestCompass(){
  if(practicing)return;
  if(!sensorsOn)return startSensors();
  const session=++compassSession;
  compassState='waiting';
  dirty=true;
  try{
    if(!window.DeviceOrientationEvent){compassState='unavailable';return;}
    const permission=typeof DeviceOrientationEvent.requestPermission==='function'
      ?await DeviceOrientationEvent.requestPermission():'granted';
    if(session!==compassSession||!sensorsOn)return;
    if(permission!=='granted'){compassState='denied';return;}
    listenOri();
    setTimeout(()=>{
      if(session===compassSession&&!hasHeading()&&compassState==='waiting'){
        compassState='silent';dirty=true;
      }
    },4500);
  }catch{
    if(session===compassSession)compassState='unavailable';
  }finally{dirty=true;}
}
async function startSensors(){
  if(practicing)return toast('Exit practice to use live sensors');
  // Mark the request active before awaiting iOS permission prompts so a second
  // tap stops this exact session instead of starting a duplicate GPS watch.
  sensorsOn=true;
  G('btnSensors').classList.add('on');
  ['pGPS','pHDG'].forEach(p=>pill(p,'warn'));
  requestCompass();
  if('geolocation'in navigator)gpsW=navigator.geolocation.watchPosition(p=>{if(sensorsOn)onGPS(p);},error=>{
    pill('pGPS','warn');
    if(error.code===1){
      stopSensors();
      toast('GPS blocked · allow location in browser settings and retry');
    }else toast('No GPS fix yet · check location signal');
  },{enableHighAccuracy:true,maximumAge:1000,timeout:15000});
  else pill('pGPS','warn');
  dirty=true;
}
function stopSensors(){compassSession++;compassState="off";NAV.hdg=null;NAV.cog=null;NAV.sog=0;NAV.pLat=NAV.pLon=NAV.pT=null;if(gpsW!=null)navigator.geolocation.clearWatch(gpsW);gpsW=null;window.removeEventListener('deviceorientationabsolute',onOriA,true);window.removeEventListener('deviceorientation',onOriR,true);window.removeEventListener('devicemotion',onMotion,true);absOri=false;sensorsOn=false;NAV.gpsAt=null;NAV.gpsAcc=null;NAV.headingAt=null;dirty=true;G('btnSensors').classList.remove('on');['pGPS','pHDG'].forEach(p=>pill(p,''));kfH.reset();kfS.reset();kfLat.reset();kfLon.reset();_hdgBuf.length=0;imuAccBuf.length=0;toast('Sensors off');}
function listenOri(){
  window.addEventListener('deviceorientationabsolute',onOriA,true);
  window.addEventListener('deviceorientation',onOriR,true);
  // DeviceMotion for roll/pitch rates and acceleration
  if(window.DeviceMotionEvent){
    if(typeof DeviceMotionEvent.requestPermission==='function'){
      DeviceMotionEvent.requestPermission().then(r=>{if(r==='granted'&&sensorsOn)window.addEventListener('devicemotion',onMotion,true);}).catch(()=>{});
    }else{
      window.addEventListener('devicemotion',onMotion,true);
    }
  }
}
function onMotion(e){
  const rr=e.rotationRate,ag=e.accelerationIncludingGravity;
  if(rr){IMU_CUR.rollRate=rr.gamma??0;IMU_CUR.pitchRate=rr.beta??0;}
  if(ag){
    const g=Math.hypot(ag.x??0,ag.y??0,ag.z??0)/9.81;
    if(g>IMU_CUR.peakG)IMU_CUR.peakG=g;
    imuAccBuf.push(g);
    // v08.58 LEAK FIX: drain only happens in telemSample(), which early-returns
    // when logging is OFF. With sensors on + logger off, this grew unbounded at
    // IMU rate (~60Hz). Hard cap here so it's bounded in every state.
    if(imuAccBuf.length>IMU_ACC_MAX)imuAccBuf.splice(0,imuAccBuf.length-IMU_ACC_MAX);
  }
}
function calibrateIMU(){
  if(!IMU_CUR.alpha&&NAV.hdg===null){toast('Need heading first — tap Sensors');return;}
  // Use current device orientation as zero reference
  IMU_CAL.alpha=IMU_CUR.alpha??0;
  IMU_CAL.beta=IMU_CUR.beta??0;
  IMU_CAL.gamma=IMU_CUR.gamma??0;
  IMU_CAL.calibrated=true;
  G('calBtn').style.background='var(--green)';
  G('calBtn').style.color='var(--ink)';
  G('calBtn').textContent='IMU CAL ✓';
  toast('IMU calibrated — mount reference set');
  saveState();
}
function imuRoll(){if(!IMU_CAL.calibrated)return null;return(IMU_CUR.gamma??0)-IMU_CAL.gamma;}
function imuPitch(){if(!IMU_CAL.calibrated)return null;return(IMU_CUR.beta??0)-IMU_CAL.beta;}
function readCompass(e,absolute){
  if(!sensorsOn)return;
  IMU_CUR.alpha=e.alpha;IMU_CUR.beta=e.beta;IMU_CUR.gamma=e.gamma;
  const ios=Number.isFinite(e.webkitCompassHeading);
  if(ios&&(e.webkitCompassAccuracy<0||e.webkitCompassHeading<0)){
    NAV.headingAt=null;compassState='calibrate';dirty=true;return;
  }
  if(!ios&&(!absolute||!Number.isFinite(e.alpha)))return;
  if(!ios&&compassState==='ios'&&hasHeading())return;
  const raw=normA(ios?e.webkitCompassHeading:360-e.alpha);
  if(!hasHeading()){kfH.reset();_hdgBuf.length=0;}
  compassState=ios?'ios':'absolute';
  NAV.hdg=kfH.update(smoothHdg(raw));NAV.headingAt=Date.now();
  pill('pHDG','ok');dirty=true;
}
function onOriA(e){readCompass(e,true);}
function onOriR(e){readCompass(e,e.absolute===true);}
function onGPS(p){
  const t=Date.now(),rawLat=p.coords.latitude,rawLon=p.coords.longitude;
  NAV.gpsAcc=p.coords.accuracy!=null?p.coords.accuracy:null;
  NAV.gpsAlt=p.coords.altitude!=null?p.coords.altitude:null;
  NAV.gpsSpeedRaw=p.coords.speed!=null?p.coords.speed*1.943844:null;
  NAV.gpsHeadingRaw=p.coords.heading!=null?p.coords.heading:null;
  const lat=kfLat.update(rawLat),lon=kfLon.update(rawLon);
  const dt=(t-NAV.pT)/1000;
  if(Number.isFinite(NAV.gpsSpeedRaw)&&NAV.gpsSpeedRaw>=0)NAV.sog=kfS.update(NAV.gpsSpeedRaw);
  if(Number.isFinite(NAV.gpsHeadingRaw))NAV.cog=NAV.gpsHeadingRaw;
  if(NAV.pLat!=null&&dt>=2&&dt<60){
    const d=haversine(NAV.pLat,NAV.pLon,lat,lon);
    const speed=d/dt*1.943844;
    if(NAV.gpsSpeedRaw==null&&speed<60)NAV.sog=kfS.update(d<3?0:speed);
    if(NAV.gpsHeadingRaw==null)NAV.cog=d>=3?brng(NAV.pLat,NAV.pLon,lat,lon):null;
  }
  if(NAV.pLat==null||dt>=2){NAV.pLat=lat;NAV.pLon=lon;NAV.pT=t;}
  if(!NAV.headingAt||t-NAV.headingAt>10000)NAV.hdg=NAV.sog>0.5?NAV.cog:null;
  NAV.lat=lat;NAV.lon=lon;NAV.gpsAt=p.timestamp||t;
  NAV.track.push({lat,lon,t});if(NAV.track.length>300)NAV.track.shift();
  pill('pGPS','ok');dirty=true;refreshOptPath();
}

// ── LOCALSTORAGE / ROUTE IMPORT-EXPORT ────────────────────
const LS='tactician_v82';
const prepFields=['pTWD','pTWS','pCurrSet','pCurrDrift','pLeeway','pTackSec','pGybeSec',
  'pOscMean','pOscTWS','pOscAmp','pOscPeriod','pStartSegs','pStartAvoid','pStartLat','pStartLon'];
function restoreBrief(saved){
  if(!saved?.origin||!saved.windModel||!CRS.wpts.length)return;
  const targets=CRS.wpts.map((mark,idx)=>({...mark,kind:'mark',idx}));
  const finish=finishTarget(saved.finish);
  if(finish)targets.push(finish);
  const portfolio=trustCoreCoursePortfolio({origin:saved.origin,targets,windModel:saved.windModel,...trustCoreSettings()});
  const result=planResultFromCoursePortfolio(portfolio);
  if(!result)return;
  PLAN.optFinish=saved.finish;
  const bias=planStartBias(saved.windForBias.twd);
  PLAN.result={...saved,result,bias};
  renderPlanResult(result,bias,saved.windForBias.twd,[]);
}
function routePackage(){
  const srcs=WSRCS.filter(s=>s.id!=='openmeteo'&&s.id!=='manual');
  return {
    app:'TACTICIAN',version:'07 REF CORE',savedAt:new Date().toISOString(),
    course:{pinA:CRS.pinA,pinB:CRS.pinB,finA:CRS.finA,finB:CRS.finB,wpts:CRS.wpts,activeMark:CRS.activeMark,tackDur:CRS.tackDur},
    race:{on:RACE.on,epoch:RACE.epoch,started:RACE.started,finishedAt:RACE.finishedAt,splits:RACE.splits},
    wind:{twd:WIND.twd,tws:WIND.tws,fetchedAt:WIND.fetchedAt,observedAt:WIND.observedAt,src:WIND.src},
    polar:{table:polarTable,angles:polarAngles},
    nav:{lat:NAV.lat,lon:NAV.lon,hdg:NAV.hdg,sog:NAV.sog,cog:NAV.cog},
    prepInputs:Object.fromEntries(prepFields.map(id=>[id,G(id).value])),
    brief:PLAN.result?{origin:PLAN.result.origin,windModel:PLAN.result.windModel,windForBias:PLAN.result.windForBias,
      windMode:PLAN.result.windMode,finish:PLAN.optFinish}:null,
    settings:{windSrcIdx,dynSrcs:srcs,imuCal:IMU_CAL,mode:appMode,plan:{startMode:PLAN.startMode,start:PLAN.start,optStart:PLAN.optStart,startOpt:{segments:Number(G('pStartSegs')&&G('pStartSegs').value)||21,avoidPct:Number(G('pStartAvoid')&&G('pStartAvoid').value)||5},windMode:PLAN.windMode,oscPhase:PLAN.oscPhase,zones:PLAN.zones}}
  };
}
function applyRoutePackage(p,fromImport=false){
  if(!p)return false;
  if(fromImport)invalidateBrief();
  const c=p.course||p;
  if(c.pinA!==undefined)CRS.pinA=c.pinA;if(c.pinB!==undefined)CRS.pinB=c.pinB;
  if(c.finA!==undefined)CRS.finA=c.finA;if(c.finB!==undefined)CRS.finB=c.finB;
  if(Array.isArray(c.wpts))CRS.wpts=c.wpts;
  if(c.activeMark!=null)CRS.activeMark=c.activeMark;else if(CRS.wpts.length&&CRS.activeMark<0)CRS.activeMark=0;
  if(c.tackDur)CRS.tackDur=c.tackDur;
  if(!fromImport&&p.race&&Number.isFinite(p.race.epoch)){
    Object.assign(RACE,{on:!!p.race.on,epoch:p.race.epoch,started:!!p.race.started,
      finishedAt:p.race.finishedAt||null,splits:Array.isArray(p.race.splits)?p.race.splits:[]});
  }
  if(fromImport)CRS.activeMark=CRS.wpts.length?0:-1;
  if(p.wind&&p.wind.src!=='Demo'){if(p.wind.twd!=null)WIND.twd=p.wind.twd;if(p.wind.tws!=null)WIND.tws=p.wind.tws;if(p.wind.fetchedAt)WIND.fetchedAt=p.wind.fetchedAt;if(p.wind.observedAt)WIND.observedAt=p.wind.observedAt;if(p.wind.src)WIND.src=p.wind.src;}
  if(p.twd!=null)WIND.twd=p.twd;if(p.tws!=null)WIND.tws=p.tws;
  const pol=p.polar||{};if(pol.table){polarTable=pol.table;const angs=Object.keys(pol.table).map(Number).sort((a,b)=>a-b);buildPolarDOM(angs.map(a=>[a,...pol.table[a]]));}
  if(pol.angles)polarAngles=pol.angles;
  for(const id of prepFields)if(p.prepInputs?.[id]!=null)G(id).value=p.prepInputs[id];
  const st=p.settings||{};
  if(st.dynSrcs&&st.dynSrcs.length){WSRCS.length=0;WSRCS.push({id:'openmeteo',name:'Open-Meteo',info:'NWP model · updates every fetch'});st.dynSrcs.forEach(s=>WSRCS.push(s));WSRCS.push({id:'manual',name:'Manual Entry',info:'Enter direction and speed below'});}
  if(st.windSrcIdx!=null)windSrcIdx=st.windSrcIdx;
  if(st.imuCal&&st.imuCal.calibrated)Object.assign(IMU_CAL,st.imuCal);
  if(st.plan){
    if(st.plan.startMode)PLAN.startMode=st.plan.startMode;
    if(st.plan.start)PLAN.start=st.plan.start;
    if(st.plan.optStart)PLAN.optStart=st.plan.optStart;
    if(st.plan.startOpt){setTimeout(()=>{const sg=G('pStartSegs'),av=G('pStartAvoid');if(sg&&st.plan.startOpt.segments)sg.value=st.plan.startOpt.segments;if(av&&st.plan.startOpt.avoidPct!=null)av.value=st.plan.startOpt.avoidPct;},0);}
    if(st.plan.windMode)PLAN.windMode=st.plan.windMode;
    if(st.plan.oscPhase)PLAN.oscPhase=st.plan.oscPhase;
    if(Array.isArray(st.plan.zones))PLAN.zones=st.plan.zones;
    setTimeout(()=>{
      if(PLAN.start){const a=G('pStartLat'),b=G('pStartLon');if(a)a.value=Number(PLAN.start.lat).toFixed(6);if(b)b.value=Number(PLAN.start.lon).toFixed(6);}
      setPlanStartMode(PLAN.startMode||'mid');setPlanWindMode(PLAN.windMode||'fixed');setOscPhase(PLAN.oscPhase||'mid');renderPlanZones();
    },0);
  }
  if(!fromImport&&p.brief)safeRun('restoreBrief',()=>restoreBrief(p.brief));
  renderWptList();renderWsrcList();dirty=true;refreshOptPath();return true;
}
function saveState(){if(practicing||COURSE_EDIT)return;try{localStorage.setItem(LS,JSON.stringify(routePackage()));}catch(e){}}
function loadState(){
  try{
    const raw=localStorage.getItem(LS);if(!raw)return;const p=JSON.parse(raw);
    applyRoutePackage(p,false);
    if((p.settings||{}).imuCal&&p.settings.imuCal.calibrated){setTimeout(()=>{const cb=G('calBtn');if(cb){cb.style.background='var(--green)';cb.style.color='var(--ink)';cb.textContent='IMU CAL ✓';}},500);}
    const restoredMode=((p.settings||{}).mode&&['plan','start','race'].includes(p.settings.mode))?p.settings.mode:'start';
    setMode(restoredMode,true);
    if(RACE.on&&RACE.epoch){
      resumeClock();
    }
    dirty=true;refreshOptPath();toast('Session restored');
  }catch(e){console.warn('loadState failed',e);}
}
function exportRoute(){
  return safeRun('exportRoute',()=>{
    if(!COURSE_EDIT)saveState();
    const data=JSON.stringify(routePackage(),null,2);
    const blob=new Blob([data],{type:'application/json'});
    const a=document.createElement('a');
    const date=new Date().toISOString().slice(0,10);
    a.href=URL.createObjectURL(blob);a.download=`tactician-route-${date}.json`;
    document.body.appendChild(a);a.click();
    setTimeout(()=>{URL.revokeObjectURL(a.href);a.remove();},800);
    toast('Route exported');
  });
}
function importRouteClick(){const f=G('routeImportFile');if(f){f.value='';f.click();}}
function handleRouteImport(ev){
  if(RACE.on||RACE.finishedAt)return toast('Reset the race before replacing its course');
  const file=ev.target.files&&ev.target.files[0];if(!file)return;
  const r=new FileReader();
  r.onload=()=>safeRun('importRoute',()=>{const p=JSON.parse(r.result);if(!applyRoutePackage(p,true)){toast('Import failed');return;}const session=COURSE_EDIT;COURSE_EDIT=null;saveState();closeModal('mCourse');restoreCourseAuxPanel(session);scheduleCourseRecompute('route-import');toast('Route imported');});
  r.onerror=()=>toast('Import failed');
  r.readAsText(file);
}
window.addEventListener('beforeunload',()=>{
  if(mapPlacement)cancelMapPlacement({restoreMode:true,silent:true});
  if(COURSE_EDIT)discardCourseEdit({silent:true,restoreMode:false});
  saveState();
});
document.addEventListener('visibilitychange',()=>{
  if(document.visibilityState==='hidden'){
    if(mapPlacement)cancelMapPlacement({restoreMode:true,silent:true});
    if(COURSE_EDIT)discardCourseEdit({silent:true,restoreMode:false});
    saveState();
  }
});

// ── CANVAS / TILES ────────────────────────────────────────
const cvT=G('cvTiles'),ctxT=cvT.getContext('2d');
const cvM=G('cvMain'),ctxM=cvM.getContext('2d');
function resizeCvs(){const w=cvM.parentElement.clientWidth,h=cvM.parentElement.clientHeight;[cvT,cvM].forEach(c=>{c.width=w*devicePixelRatio;c.height=h*devicePixelRatio;c.style.width=w+'px';c.style.height=h+'px';});dirty=true;}
new ResizeObserver(resizeCvs).observe(G('chartWrap'));resizeCvs();

const TILE='https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const TILE_CACHE_MAX=196;
function ll2tile(lat,lon,z){const n=2**z,x=Math.floor((lon+180)/360*n),lr=lat*Math.PI/180,y=Math.floor((1-Math.log(Math.tan(lr)+1/Math.cos(lr))/Math.PI)/2*n);return{x,y,z};}
function tile2ll(x,y,z){const n=2**z,lon=x/n*360-180,lr=Math.atan(Math.sinh(Math.PI*(1-2*y/n)));return{lat:lr*180/Math.PI,lon};}
function getTile(z,x,y){
  const k=`${z}/${x}/${y}`;if(tileCache[k])return tileCache[k];
  const keys=Object.keys(tileCache);if(keys.length>=TILE_CACHE_MAX)keys.slice(0,keys.length-TILE_CACHE_MAX+1).forEach(old=>delete tileCache[old]);
  const img=new Image();img.onload=()=>{if(tileCache[k])tileCache[k].ok=true;dirty=true;};img.onerror=()=>{if(tileCache[k])tileCache[k].err=true;dirty=true;};img.src=TILE.replace('{z}',z).replace('{x}',x).replace('{y}',y);return tileCache[k]={img,ok:false,err:false};
}

let lineOnly=true;
const startView={scale:1,ox:0,oy:0};
function expandMap(on=!document.body.classList.contains('map-full')){
  document.body.classList.toggle('map-full',on);
  document.querySelectorAll('.expandMap').forEach(el=>el.textContent=on?'Done':'Expand');
  dirty=true;
}
function paintTiles(ctx,b,W,H,view,note){
  if(!VIEW.map||W<1||H<1){note.textContent='';return;}
  const nw=unproj(0,0,b,W,H,view),se=unproj(W,H,b,W,H,view);
  if(nw.lat>85||se.lat< -85||se.lon<=nw.lon){note.textContent='Course only';return;}
  const z=Math.min(17,Math.max(0,Math.round(Math.log2(W*360/(256*(se.lon-nw.lon))))));
  const lo=ll2tile(nw.lat,nw.lon,z),hi=ll2tile(se.lat,se.lon,z);
  let ok=0,failed=0;
  ctx.save();ctx.globalAlpha=.76;
  for(let tx=lo.x;tx<=hi.x&&tx<lo.x+12;tx++)for(let ty=lo.y;ty<=hi.y&&ty<lo.y+12;ty++){
    const t=getTile(z,(tx+2**z)%2**z,ty);
    if(t.err){failed++;continue;}
    if(!t.ok)continue;
    const a=tile2ll(tx,ty,z),d=tile2ll(tx+1,ty+1,z);
    const p=proj(a.lat,a.lon,b,W,H,view),q=proj(d.lat,d.lon,b,W,H,view);
    ctx.drawImage(t.img,p.x,p.y,q.x-p.x+1,q.y-p.y+1);ok++;
  }
  ctx.restore();
  note.textContent=ok?'© OpenStreetMap contributors':failed?'Map unavailable · course only':'Loading map…';
}
function renderTiles(b,W,H){
  ctxT.save();ctxT.scale(devicePixelRatio,devicePixelRatio);ctxT.clearRect(0,0,W,H);
  paintTiles(ctxT,b,W,H,VIEW,G('raceTiles'));ctxT.restore();
}
window.addEventListener('online',()=>{tileCache={};dirty=true;});
function toggleMap(){VIEW.map=!VIEW.map;if(VIEW.map)tileCache={};G('mapBtn').classList.toggle('on',VIEW.map);G('mapBtn').textContent=VIEW.map?'MAP ON':'MAP';dirty=true;}
function toggleDevOverlay(){VIEW.dev=!VIEW.dev;const b=G('devBtn');if(b){b.classList.toggle('on',VIEW.dev);b.textContent=VIEW.dev?'DEV ON':'DEV';}dirty=true;}

// Touch
function tDst(t){return Math.hypot(t[0].clientX-t[1].clientX,t[0].clientY-t[1].clientY);}
let lastTap=0,suppressTap=false;
cvM.addEventListener('touchstart',e=>{
  e.preventDefault();VIEW.locked=true;
  if(e.touches.length===2){VIEW.pd=tDst(e.touches);VIEW.bs=VIEW.scale;VIEW.box=VIEW.ox;VIEW.boy=VIEW.oy;VIEW.tapMoved=true;}
  else{VIEW.drag=true;VIEW.lx=e.touches[0].clientX;VIEW.ly=e.touches[0].clientY;VIEW.sx=VIEW.lx;VIEW.sy=VIEW.ly;VIEW.tapMoved=false;}
},{passive:false});
cvM.addEventListener('touchmove',e=>{
  e.preventDefault();
  if(e.touches.length===2&&VIEW.pd){const nd=tDst(e.touches),sf=nd/VIEW.pd,ns=Math.max(0.3,Math.min(32,VIEW.bs*sf));const r=cvM.getBoundingClientRect(),mx=((e.touches[0].clientX+e.touches[1].clientX)/2-r.left)/r.width,my=((e.touches[0].clientY+e.touches[1].clientY)/2-r.top)/r.height;VIEW.ox=mx-(mx-VIEW.box)*(ns/VIEW.bs);VIEW.oy=my-(my-VIEW.boy)*(ns/VIEW.bs);VIEW.scale=ns;VIEW.tapMoved=true;dirty=true;}
  else if(e.touches.length===1&&VIEW.drag){const dx=e.touches[0].clientX-VIEW.lx,dy=e.touches[0].clientY-VIEW.ly;if(Math.hypot(e.touches[0].clientX-VIEW.sx,e.touches[0].clientY-VIEW.sy)>10)VIEW.tapMoved=true;VIEW.ox+=dx/cvM.clientWidth;VIEW.oy+=dy/cvM.clientHeight;VIEW.lx=e.touches[0].clientX;VIEW.ly=e.touches[0].clientY;dirty=true;}
},{passive:false});
cvM.addEventListener('touchend',e=>{if(e.touches.length<2)VIEW.pd=null;if(e.touches.length===0)VIEW.drag=false;},{passive:true});
// Tap on chart: edit existing marks, or add Pin A → Pin B → next course mark.
// v08.35: centralize tap handling and support both touch and mouse/click.
// The prior patch only listened to touchend and refused taps when getBounds()
// had no GPS/course seed, so a fresh load often had no usable tap target.
let _lastTouchMapTap=0;
let mapPlacement=null;

function mapPlacementLabel(target){
  return target==='pinA'?'Pin A':target==='pinB'?'Pin B':target==='mark'?'next RC mark':'plan start';
}
function updateMapPlacementUI(){
  const bar=G('mapSetup');if(!bar)return;
  bar.classList.toggle('open',!!mapPlacement);
  if(!mapPlacement)return;
  const isPlan=mapPlacement.context==='plan';
  G('mapSetupTitle').textContent=isPlan?'PLAN START · MAP':'COURSE MAP SETUP';
  G('mapSetupHint').textContent=mapPlacement.target==='mark'
    ?`Tap to add Mark ${CRS.wpts.length+1}. Keep tapping for more.`
    :`Tap the map to place ${mapPlacementLabel(mapPlacement.target)}.`;
  G('mapSetupCourseActions').style.display=isPlan?'none':'flex';
  G('mapSetupPlanAction').style.display=isPlan?'block':'none';
  ['pinA','pinB','mark'].forEach(target=>G('mapSetup'+(target==='pinA'?'PinA':target==='pinB'?'PinB':'Mark')).classList.toggle('on',mapPlacement.target===target));
  G('mapSetupPlanAction').classList.toggle('on',mapPlacement.target==='planStart');
  G('mapSetupDone').textContent=isPlan?'CANCEL':'BACK TO COURSE';
}
function setMapPlacementShell(active){
  const app=document.querySelector('.app');if(app)app.classList.toggle('map-placement-active',!!active);
  ['mBtnP','mBtnS','mBtnR'].forEach(id=>{const el=G(id);if(el)el.disabled=!!active;});
}
function beginMapPlacement(target,context,returnTab){
  if(context==='course')beginCourseEdit();
  const previousMode=appMode;
  const sensorPanel=G('sensorPanel');
  mapPlacement={
    target,context,returnTab:returnTab||'line',previousMode,placed:false,
    previousPlanStart:PLAN.start?{...PLAN.start}:null,previousPlanMode:PLAN.startMode,
    sensorPanelWasOpen:!!(sensorPanel&&sensorPanel.style.display==='flex')
  };
  if(sensorPanel)sensorPanel.style.display='none';
  closeModal('mCourse');
  setMode('race',true,false);setMapPlacementShell(true);
  VIEW.locked=false;VIEW.scale=1;VIEW.ox=0;VIEW.oy=0;
  _lastBoundsKey='';
  updateMapPlacementUI();dirty=true;
  toast(`Tap map to place ${mapPlacementLabel(target)}`);
}
function beginCourseMapSetup(target,returnTab){
  beginMapPlacement(target,'course',returnTab);
}
function selectMapPlacementTarget(target){
  if(!mapPlacement)return;
  mapPlacement.target=target;
  updateMapPlacementUI();
  toast(`Tap map to place ${mapPlacementLabel(target)}`);
}
function restorePlacementAux(done){
  if(done&&done.context==='plan'&&done.sensorPanelWasOpen){const p=G('sensorPanel');if(p)p.style.display='flex';}
}
function finishMapPlacement(){
  if(!mapPlacement)return;
  const done=mapPlacement;
  mapPlacement=null;setMapPlacementShell(false);
  if(done.context==='plan')planStartTapArmed=false;
  updateMapPlacementUI();
  setMode(done.previousMode||'start',true);
  if(done.context==='course'){
    renderWptList();openModal('mCourse');mTab('mCourse',done.returnTab||'line');
  }else{
    setPlanStartMode(PLAN.start?'custom':PLAN.startMode);restorePlacementAux(done);
    if(done.placed)saveState();
  }
  dirty=true;
}
function cancelMapPlacement({restoreMode=true,silent=false}={}){
  if(!mapPlacement)return;
  const done=mapPlacement;mapPlacement=null;planStartTapArmed=false;setMapPlacementShell(false);updateMapPlacementUI();
  if(done.context==='plan'){
    PLAN.start=done.previousPlanStart?{...done.previousPlanStart}:null;PLAN.startMode=done.previousPlanMode||'mid';setPlanStartMode(PLAN.startMode);restorePlacementAux(done);
  }
  if(restoreMode)setMode(done.previousMode||'start',true);
  dirty=true;if(!silent)toast('Placement cancelled');
}
function leaveMapPlacement(){
  if(!mapPlacement)return;
  if(mapPlacement.context==='plan')cancelMapPlacement();
  else finishMapPlacement();
}
function handleMapTapClient(clientX,clientY){
  if(suppressTap||VIEW.tapMoved)return;
  const rect=cvM.getBoundingClientRect();
  const tx=clientX-rect.left,ty=clientY-rect.top;
  if(tx<0||ty<0||tx>rect.width||ty>rect.height)return;
  const b=getBounds(true);if(!b){toast('Map not ready');return;}
  const W=cvM.clientWidth,H=cvM.clientHeight;
  const ll=unproj(tx,ty,b,W,H);
  // Explicit placement mode wins over hit-testing so an existing point can be
  // repositioned with one deliberate tap instead of opening the edit sheet.
  if(mapPlacement){mapTapAdd(ll.lat,ll.lon);return;}
  // Check all interactive points first; tapping an existing object edits it.
  const hits=[];
  function chk(lat,lon,type,idx){
    if(lat==null||lon==null)return;
    const p=proj(lat,lon,b,W,H);
    const dist=Math.hypot(p.x-tx,p.y-ty);
    if(dist<28)hits.push({dist,type,idx});
  }
  if(CRS.pinA)chk(CRS.pinA.lat,CRS.pinA.lon,'pinA');
  if(CRS.pinB)chk(CRS.pinB.lat,CRS.pinB.lon,'pinB');
  if(CRS.finA&&CRS.finA!==CRS.pinA)chk(CRS.finA.lat,CRS.finA.lon,'finA');
  if(CRS.finB&&CRS.finB!==CRS.pinB)chk(CRS.finB.lat,CRS.finB.lon,'finB');
  CRS.wpts.forEach((w,i)=>chk(w.lat,w.lon,'wpt',i));
  if(hits.length){hits.sort((a,b)=>a.dist-b.dist);const h=hits[0];openEdit(h.type,h.idx);return;}
  mapTapAdd(ll.lat,ll.lon);
}
cvM.addEventListener('touchend',e=>{
  if(e.touches.length>0||VIEW.tapMoved)return; // only final clean single-tap
  const touch=e.changedTouches&&e.changedTouches[0];
  if(!touch||suppressTap)return;
  // In an explicit setup flow every deliberate tap is data. Never reinterpret
  // a quick second pin/mark tap as the Race map's double-tap zoom gesture.
  if(mapPlacement){lastTap=0;_lastTouchMapTap=Date.now();handleMapTapClient(touch.clientX,touch.clientY);return;}
  const n=Date.now();
  if(n-lastTap<280){VIEW.scale=1;VIEW.ox=0;VIEW.oy=0;VIEW.locked=false;suppressTap=true;setTimeout(()=>suppressTap=false,350);dirty=true;lastTap=n;return;}
  lastTap=n;
  _lastTouchMapTap=Date.now();
  handleMapTapClient(touch.clientX,touch.clientY);
},{passive:true});
cvM.addEventListener('click',e=>{
  // Desktop testing / iPad trackpad. Ignore synthetic click after touch.
  if(Date.now()-_lastTouchMapTap<700)return;
  handleMapTapClient(e.clientX,e.clientY);
});

// Bounds + projection
function numVal(id){const el=G(id),v=el?parseFloat(el.value):NaN;return Number.isFinite(v)?v:null;}
function getBounds(allowSeed=false){
  const pts=[];if(CRS.pinA)pts.push(CRS.pinA);if(CRS.pinB)pts.push(CRS.pinB);
  CRS.wpts.forEach(w=>pts.push(w));if(CRS.finA)pts.push(CRS.finA);if(CRS.finB)pts.push(CRS.finB);
  const pst=planStartPoint&&planStartPoint();if(pst)pts.push({lat:pst.lat,lon:pst.lon});
  if(NAV.lat!=null&&NAV.lon!=null)pts.push({lat:NAV.lat,lon:NAV.lon});
  // v08.35 TAPMAPFIX: allow a fresh map to be tappable before GPS or a saved
  // course exists. Use visible form coordinates as the seed if present, then a
  // Little River fallback so testing can start from a blank state.
  if(!pts.length&&allowSeed){
    const aLat=numVal('cALat'),aLon=numVal('cALon'),bLat=numVal('cBLat'),bLon=numVal('cBLon');
    if(aLat!=null&&aLon!=null)pts.push({lat:aLat,lon:aLon});
    if(bLat!=null&&bLon!=null)pts.push({lat:bLat,lon:bLon});
    const wLat=numVal('wLat'),wLon=numVal('wLon');
    if(wLat!=null&&wLon!=null)pts.push({lat:wLat,lon:wLon});
    if(!pts.length)pts.push({lat:33.8422,lon:-78.6103},{lat:33.8393,lon:-78.6054});
  }
  if(!pts.length)return null;
  let s=Infinity,n=-Infinity,w=Infinity,e=-Infinity;
  pts.forEach(p=>{s=Math.min(s,p.lat);n=Math.max(n,p.lat);w=Math.min(w,p.lon);e=Math.max(e,p.lon);});
  const pLa=Math.max((n-s)*0.35,0.005),pLo=Math.max((e-w)*0.35,0.006);
  return{s:s-pLa,n:n+pLa,w:w-pLo,e:e+pLo};
}
let _lastBoundsKey='';
function autoFit(b){
  if(!b||VIEW.locked)return;
  const k=`${b.s.toFixed(4)},${b.n.toFixed(4)},${b.w.toFixed(4)},${b.e.toFixed(4)}`;
  if(k===_lastBoundsKey)return;
  _lastBoundsKey=k;VIEW.scale=1;VIEW.ox=0;VIEW.oy=0;
}
function proj(lat,lon,b,W,H,view=VIEW){
  // v08.33 TRUE-MAP: aspect-correct equirectangular projection.
  // One uniform nm→px scale is used for both axes, so a true bearing drawn on
  // the map has the same visual angle as the boat heading glyph. The previous
  // projection scaled longitude by W and latitude by H independently; that
  // stretched the map and made a correct 336° route visually look like ~294°.
  const cLat=(b.n+b.s)/2,cLon=(b.e+b.w)/2;
  const cosLat=Math.max(0.05,Math.cos(cLat*Math.PI/180));
  const xNm=(lon-cLon)*60*cosLat;
  const yNm=(lat-cLat)*60;
  const xSpan=Math.max(0.001,(b.e-b.w)*60*cosLat);
  const ySpan=Math.max(0.001,(b.n-b.s)*60);
  const pxPerNm=Math.min(W/xSpan,H/ySpan)*view.scale;
  return{
    x:W/2 + view.ox*W + xNm*pxPerNm,
    y:H/2 + view.oy*H - yNm*pxPerNm
  };
}

function unproj(x,y,b,W,H,view=VIEW){
  // Inverse of proj(): screen px → lat/lon using the same true-map scale.
  const cLat=(b.n+b.s)/2,cLon=(b.e+b.w)/2;
  const cosLat=Math.max(0.05,Math.cos(cLat*Math.PI/180));
  const xSpan=Math.max(0.001,(b.e-b.w)*60*cosLat);
  const ySpan=Math.max(0.001,(b.n-b.s)*60);
  const pxPerNm=Math.min(W/xSpan,H/ySpan)*view.scale;
  const xNm=(x-(W/2+view.ox*W))/pxPerNm;
  const yNm=((H/2+view.oy*H)-y)/pxPerNm;
  return{lat:cLat+yNm/60,lon:cLon+xNm/(60*cosLat)};
}
function mapTapAdd(lat,lon){
  const pt={lat,lon};
  if(mapPlacement){
    const target=mapPlacement.target;
    if(target==='planStart'){
      PLAN.start={lat,lon,label:'Custom'};PLAN.startMode='custom';planStartTapArmed=false;
      const a=G('pStartLat'),b=G('pStartLon');if(a)a.value=lat.toFixed(6);if(b)b.value=lon.toFixed(6);
      mapPlacement.placed=true;toast('Plan start set from map');dirty=true;finishMapPlacement();return;
    }
    const existing=[];
    if(target!=='pinA'&&CRS.pinA)existing.push(CRS.pinA);
    if(target!=='pinB'&&CRS.pinB)existing.push(CRS.pinB);
    CRS.wpts.forEach(w=>existing.push(w));
    if(existing.some(p=>haversine(p.lat,p.lon,lat,lon)<6)){toast('Too close to an existing point · nudge and tap again');return;}
    if(target==='pinA'){
      CRS.pinA=pt;G('cALat').value=lat.toFixed(6);G('cALon').value=lon.toFixed(6);
      mapPlacement.placed=true;mapPlacement.target='pinB';toast('Pin A set · tap Pin B');
    }else if(target==='pinB'){
      CRS.pinB=pt;G('cBLat').value=lat.toFixed(6);G('cBLon').value=lon.toFixed(6);
      mapPlacement.placed=true;toast('Pin B set');dirty=true;finishMapPlacement();return;
    }else{
      const label=String(CRS.wpts.length+1);
      CRS.wpts.push({label,lat,lon,rounding:'port'});if(CRS.activeMark<0)CRS.activeMark=0;
      mapPlacement.placed=true;renderWptList();toast('Mark '+label+' added · tap again or Back to Course');
    }
    updateMapPlacementUI();dirty=true;return;
  }
  if(planStartTapArmed){
    PLAN.start={lat,lon,label:'Custom'};
    PLAN.startMode='custom';
    const a=G('pStartLat'),b=G('pStartLon');if(a)a.value=lat.toFixed(6);if(b)b.value=lon.toFixed(6);
    planStartTapArmed=false;
    setPlanStartMode('custom');
    toast('Plan start set from map');
    saveState();dirty=true;
    return;
  }
  // Blank Race-map taps are navigation gestures only. Course points can be
  // created solely through the explicit Course setup transaction.
}

function sr(base){return Math.max(base,base*Math.sqrt(VIEW.scale)*0.7);}

// ── RAF LOOP ──────────────────────────────────────────────
function rafLoop(){
  if(dirty){
    dirty=false;
    safeRun('renderFrame',renderFrame);
  }
  requestAnimationFrame(rafLoop);
}
function updateSensorPanel(){
  const now=Date.now();
  if(NAV.gpsAt&&now-NAV.gpsAt>15000)pill('pGPS','warn');
  if(NAV.headingAt&&now-NAV.headingAt>10000)pill('pHDG','warn');
  if((WIND.observedAt||WIND.fetchedAt)&&now-(WIND.observedAt||WIND.fetchedAt)>300000)pill('pWND','warn');
  const heading=hasHeading(),course=!heading&&displayBearing()!=null;
  const status={off:'Enable sensors to check the compass.',waiting:'Waiting for compass…',
    denied:'Compass permission denied. Allow motion and orientation in Safari, then retry.',
    unavailable:'Compass unavailable here. Open this link in Safari and retry.',
    silent:'No compass readings. Try Safari and allow motion and orientation.',
    calibrate:'Compass accuracy unavailable. Move away from metal and retry.'};
  if(sensorsOn)pill('pHDG',heading?'ok':'warn');
  G('pHDG').lastChild.textContent=sensorsOn&&!heading?'HDG ?':'HDG';
  G('sensorPanel').classList.toggle('active',G('sensorPanel').style.display==='flex');
  G('fixStatus').textContent=liveFix()?'GPS ±'+Math.round(NAV.gpsAcc)+' m · '+NAV.sog.toFixed(1)+' kt':sensorsOn?'Waiting for accurate GPS':'GPS off';
  G('compassStatus').textContent=heading?'Heading '+Math.round(NAV.hdg)%360+'° · '+(practicing?'Simulation':'Phone compass'):
    (status[compassState]||'Compass reading expired. Move the phone or retry.')+
    (course?' Showing GPS course (COG).':'');
  G('retryCompass').hidden=heading||practicing;
  G('retryCompass').textContent=sensorsOn?'Retry compass':'Enable sensors';
  // Keep sensor panel pills in sync
  ['GPS','HDG','WND'].forEach(k=>{
    const src=G('p'+k),dst=G('sp_'+k);
    if(dst&&src)dst.className=src.className;
  });
  // IMU cal status
  const cs=G('imuCalStatus');
  if(cs){
    if(IMU_CAL.calibrated){cs.textContent='IMU calibrated ✓  roll:'+( imuRoll()!=null?imuRoll().toFixed(1)+'°':'--')+' pitch:'+(imuPitch()!=null?imuPitch().toFixed(1)+'°':'--');cs.style.color='var(--green)';}
    else{cs.textContent='IMU not calibrated — lock mount then tap Calibrate';cs.style.color='var(--muted)';}
  }
  // Sensors on/off button
  const sb=G('sensOnBtn');
  if(sb){sb.textContent=sensorsOn?'Stop sensors':'Start sensors';sb.hidden=!sensorsOn;sb.className=sensorsOn?'mbtn amb':'mbtn sec';}
  // Telem log button
  const tb=G('telemTogBtn');
  if(tb){
    tb.textContent=TELEM.active?'STOP LOG ■':'START LOG ▶';
    tb.className=TELEM.active?'mbtn amb':'mbtn sec';
    G('btnTelem').classList.toggle('on',TELEM.active);
  }
}
// Freshness changes even when no new event arrives. Keep the confidence pills
// honest without forcing a full chart redraw every second.
setInterval(()=>{if(!document.hidden)dirty=true;},1000);
function renderFrame(){
  updateStartUI();
  updateRaceUI();
  const compass=hasHeading();
  const bearing=displayBearing();
  for(const id of ['rHDG','sHDG']){
    const field=G(id);
    field.textContent=bearing==null?'—':Math.round(bearing)%360+'°';
    field.nextElementSibling.textContent=compass||bearing==null?'HDG':'COG';
  }
  if(!compass)G('rTWA').textContent=G('sTWA').textContent='—';
  updateSensorPanel();
  if(appMode==='race')renderChart();
  if(appMode==='start')drawLineChart();
  drawWindRose();
}

// ── START MODE UI ─────────────────────────────────────────
function updateStartUI(){
  if(appMode!=='start')return;
  const m=liveFix()?startMetrics():null;
  G('setupGps').textContent=liveFix()?'GPS ready · ±'+Math.round(NAV.gpsAcc)+' m':sensorsOn?'Waiting for GPS · sensors':'Enable GPS';
  G('welcome').hidden=!!(CRS.pinA&&CRS.pinB)||RACE.on;
  G('welcome').classList.toggle('located',!!liveFix());
  const action=G('nextAction');
  action.hidden=!G('welcome').hidden;
  const step=!CRS.pinA||!CRS.pinB?['Set start line','mCourse']:
    !usableLine(CRS.pinA,CRS.pinB)?['Pins too close · reset start line','mCourse']:
    !CRS.wpts.length?['Add first mark','marks']:
    !liveFix()?[sensorsOn?'Waiting for GPS · check sensors':'Enable GPS','gps']:
    !WIND.tws||WIND.src?.startsWith('PLAN-')||isWindStale()?['Update wind','mWind']:
    RACE.on?[RACE.started?'Return to race':'Countdown running','race']:['Set start timer','mTimer'];
  action.textContent=step[0];
  action.hidden||=step[1]==='race'&&!RACE.started;
  action.onclick=()=>{
    const target=step[1];
    if(target==='gps')return sensorsOn?openSensorsPanel():startSensors();
    if(target==='race')return setMode('race');
    if(target==='marks'||target==='mCourse'){
      openModal('mCourse');
      return mTab('mCourse',target==='marks'?'marks':'line');
    }
    openModal(target);
  };
  // START v2 labels: target-intercept instrument, not old line TTL schematic.
  const ttlLbl=G('tsTTL')&&G('tsTTL').parentElement.querySelector('.tsl'); if(ttlLbl)ttlLbl.textContent='TTS';
  const ttlSub=G('tsTTL')&&G('tsTTL').parentElement.querySelector('.tss'); if(ttlSub)ttlSub.textContent='time to start point';
  const burnLbl=G('tsBURN')&&G('tsBURN').parentElement.querySelector('.tsl'); if(burnLbl)burnLbl.textContent='BURN';
  const distLbl=G('tsCOMMIT')&&G('tsCOMMIT').parentElement.querySelector('.tsl'); if(distLbl)distLbl.textContent='DIST';
  const distSub=G('tsCOMMIT')&&G('tsCOMMIT').parentElement.querySelector('.tss'); if(distSub)distSub.textContent='distance to start point';

  if(m&&Number.isFinite(m.ttl)){G('tsTTL').textContent=fmtT(m.ttl);G('tsTTL').className='tsv hi';}
  else{G('tsTTL').textContent='--:--';G('tsTTL').className='tsv hi';}

  if(m&&Number.isFinite(m.burn)&&RACE.on&&!RACE.started){
    G('tsBURN').textContent=(m.burn>=0?'+':'')+fmtT(m.burn);
    G('tsBURN').className='tsv '+(m.burn<0?'crit':m.burn<12?'warn':'ok');
    G('tsBurnSub').textContent=m.burn>=0?'early / kill':'late / build';
  }else{G('tsBURN').textContent=RACE.on?'—':'NO TMR';G('tsBURN').className='tsv warn';G('tsBurnSub').textContent=RACE.on?'no closing time':'start timer';}

  if(m){
    const d=m.distM<1000?Math.round(m.distM)+'m':(m.distM/1852).toFixed(2)+'nm';
    G('tsCOMMIT').textContent=d;
    G('tsCOMMIT').className='tsv '+(m.distM<10?'ok':m.distM<45?'warn':'hi');
  }else{G('tsCOMMIT').textContent='--';G('tsCOMMIT').className='tsv';}

  // Sensor/wind strip remains useful but secondary.
  G('sHDG').textContent=NAV.hdg!=null?Math.round(NAV.hdg)+'°':'---';
  G('sSOG').textContent=liveFix()?NAV.sog.toFixed(1):'—';
  G('sTWA').textContent=(WIND.twd!=null&&NAV.hdg!=null)?Math.round(Math.abs(angDiff(WIND.twd,NAV.hdg)))+'°':'---';
  G('wrDir').textContent=WIND.twd!=null?Math.round(WIND.twd)+'°':'---';
  G('wrSpd').textContent=WIND.tws!=null?WIND.tws.toFixed(1)+'kt':'--kt';
  const age=windAge();G('wrAge').textContent=age;G('wrAge').className='wr-age'+(isWindStale()?' stale':'');
  const tr=windTrend(),tv=G('wtvEl'),tl=G('wtlEl'),tn=G('wtnEl');
  if(tr.t==='NO DATA'||tr.t==='STEADY'){tv.textContent=tr.t;tv.className='wtv steady';tl.textContent='SHIFT';}
  else if(tr.t==='LEFT'){tv.textContent=`←${tr.d}°`;tv.className='wtv lift';tl.textContent='LEFT';}
  else{tv.textContent=`→${tr.d}°`;tv.className='wtv hdr';tl.textContent='RIGHT';}
  const sn=shiftNote();tn.textContent=sn==='STEADY'?'':sn;

  // Left cell: heading to target start point.
  if(m&&m.distM>Math.max(1,NAV.gpsAcc)&&Number.isFinite(m.brgToStart)){
    G('ctsApp').textContent=Math.round(m.brgToStart)+'°';
    const at=G('ctsTApp');
    at.textContent='BEARING';
    at.className='cts-tack none';
    G('ctsSApp').textContent=m.target.label||'Start point';
  }else{G('ctsApp').textContent='---°';G('ctsTApp').textContent='--';G('ctsTApp').className='cts-tack none';G('ctsSApp').textContent=m?'within GPS accuracy':'set line/GPS';}

  // Right cell: post-start race heading to first waypoint — same idea as Race mode.
  const ps=m?.post||(previewPlan()?startPostInstructionFromTarget(startTargetPoint()):null);
  if(ps){
    G('ctsPost').textContent=ps.hdg+'°';
    const pt=G('ctsTPost');
    if(ps.tack==='reach'){pt.textContent='REACH';pt.className='cts-tack none';}
    else{pt.textContent=`${ps.tack==='stbd'?'STBD':'PORT'} TACK`;pt.className='cts-tack '+(ps.tack==='stbd'?'stbd':'port');}
    G('ctsSPost').textContent=(previewPlan()?'PREP':'POST-GUN')+' · '+Math.round(ps.path[1].track)%360+'° track';
  }else{G('ctsPost').textContent='---°';G('ctsTPost').textContent='--';G('ctsTPost').className='cts-tack none';G('ctsSPost').textContent='set Mark 1 & wind';}
  if(m&&m.trust){
    if(m.trust.commandState==='NO RELIABLE SOLUTION'){
      if(!previewPlan()){
        G('ctsPost').textContent='---°';G('ctsTPost').textContent='NO RELIABLE SOLUTION';G('ctsTPost').className='cts-tack none';
        G('ctsSPost').textContent=m.trust.reasons[0]||'sensor input unavailable';
      }
    }else if(m.trust.commandState==='ESTIMATE'){

      G('ctsSPost').textContent='ESTIMATE · '+G('ctsSPost').textContent;
    }
  }
}
// ── RACE MODE UI ──────────────────────────────────────────
function updateRaceUI(){
  if(appMode!=='race')return;
  const tac=tactics();
  // Hero CTS
  const hn=G('heroNum'),hs=G('heroSub');
  const instr=routeFirstInstruction();
  if(!tac&&!instr){hn.textContent='---°';hn.className='hero-num none';hs.textContent='SET COURSE & WIND';hs.className='hero-sub';}
  else if(instr){
    const side=instr.side||'none';
    hn.textContent=instr.hdg+'°';
    hn.className='hero-num '+side;
    let sub='';
    if(instr.leg==='reach'||side==='reach')sub='REACH · ROUTE';
    else sub=(side==='stbd'?'\u25ba STBD':'\u25c4 PORT')+' '+instr.action+' · ROUTE';
    if(instr.vmg!==null)sub+=' · VMG '+instr.vmg.toFixed(1)+'kt';
    const shift=tac&&tac.shift&&tac.shift!=='STEADY'?' · '+tac.shift:'';
    hs.textContent=sub+shift;
    hs.className='hero-sub '+(tac&&tac.shift&&tac.shift.includes('LIFTED')?'lift':tac&&tac.shift&&tac.shift.includes('HEADED')?'hdr':side);
  }
  else{
    hn.textContent=Math.round(tac.bestHdg)+'°';
    hn.className='hero-num '+tac.best;
    let sub='';
    if(tac.leg==='upwind')sub=(tac.best==='stbd'?'\u25ba STBD':'\u25c4 PORT')+' TACK · VMG '+tac.bestVMG.toFixed(1)+'kt';
    else if(tac.leg==='downwind')sub=(tac.best==='stbd'?'\u25ba STBD':'\u25c4 PORT')+' GYBE · VMG '+tac.bestVMG.toFixed(1)+'kt';
    else sub='REACH · '+(tac.note||'');
    const shift=tac.shift&&tac.shift!=='STEADY'?' · '+tac.shift:'';
    hs.textContent=sub+shift;
    hs.className='hero-sub '+(tac.shift&&tac.shift.includes('LIFTED')?'lift':tac.shift&&tac.shift.includes('HEADED')?'hdr':tac.best);
  }
  // Secondary
  G('rHDG').textContent=NAV.hdg!=null?Math.round(NAV.hdg)+'°':'---';
  G('rSOG').textContent=liveFix()?NAV.sog.toFixed(1):'—';
  G('rTWA').textContent=(WIND.twd!=null&&NAV.hdg!=null)?Math.abs(Math.round(angDiff(WIND.twd,NAV.hdg)))+'° '+(angDiff(WIND.twd,NAV.hdg)<0?'S':'P'):'---';
  G('rVMG').textContent=optPath.meta?.avgVmg?.toFixed(1)??'--';
  // Wind badge
  G('wbSpd').textContent=WIND.tws!=null?Math.round(WIND.tws)+'kt':'--kt';
  G('wbDir').textContent=WIND.twd!=null?Math.round(WIND.twd)+'°':'---°';
  const stale=isWindStale(),age=windAge();
  G('wbAge').textContent=age;G('wbAge').className='wb-age'+(stale?' stale':'');
  const tr=windTrend(),te=G('wbTrend');
  if(tr.t==='NO DATA'||tr.t==='STEADY'){te.textContent=tr.t;te.className='wb-trend';}
  else if(tr.t==='LEFT'){te.textContent=`\u2190${tr.d}° LEFT`;te.className='wb-trend lift';}
  else{te.textContent=`\u2192${tr.d}° RIGHT`;te.className='wb-trend hdr';}
  // Leg chip
  const lc=G('legChip'),tm=activeMark();
  const first=ACTIVE_RACE_SOLUTION?.coursePortfolio?.recommended?.first;
  if(first&&tm){
    lc.textContent='TO '+tm.label+' · '+first.distNm.toFixed(2)+' nm route · '+fmtDur(first.etaSec);
    lc.style.color=RACE.started?'var(--teal)':'var(--amber)';
    lc.style.display='block';
  }else lc.style.display='none';
  updateModelPanel();
  // XTE
  const x=computeXTE(),xteM=x!=null?Math.round(Math.abs(x)):null;
  const xc=G('xteChip'),xv=G('xteVal');
  if(RACE.started&&!RACE.finishedAt&&liveFix()&&xteM!=null){xv.textContent=xteM+'m '+(x>0?'R':'L');xv.className='xte-val'+(xteM>100?' crit':xteM>50?' warn':'');xc.style.display='block';}
  else xc.style.display='none';
  // Mark advance / manual round control (v08.51)
  updateRoundControl();
}

// ── LINE CHART (start mode mini chart) ───────────────────
function positionDot(ctx,p){
  ctx.fillStyle='#087af5';ctx.strokeStyle='white';ctx.lineWidth=3;
  ctx.beginPath();ctx.arc(p.x,p.y,8,0,2*Math.PI);ctx.fill();ctx.stroke();
}
function drawLineChart(){
  const c=G('cvLC'),W=c.parentElement.clientWidth,H=c.parentElement.clientHeight||260;
  c.width=W*devicePixelRatio;c.height=H*devicePixelRatio;
  c.style.width=W+'px';c.style.height=H+'px';
  const x=c.getContext('2d');x.save();x.scale(devicePixelRatio,devicePixelRatio);
  x.clearRect(0,0,W,H);x.fillStyle='#050d18';x.fillRect(0,0,W,H);
  const hint=G('lcHint');
  if(!CRS.pinA||!CRS.pinB){
    G('startTiles').textContent='';
    if(liveFix()){
      const b={n:NAV.lat+.004,s:NAV.lat-.004,w:NAV.lon-.005,e:NAV.lon+.005};
      paintTiles(x,b,W,H,startView,G('startTiles'));
      positionDot(x,{x:W/2,y:H/2});
    }
    x.restore();return;
  }
  hint.style.display='none';

  const target=startTargetPoint();
  const m=liveFix()?startMetrics():previewPlan()?{target,post:startPostInstructionFromTarget(target)}:null;
  const pts=[CRS.pinA,CRS.pinB];
  if(!lineOnly&&m?.post)pts.push(...m.post.path);
  if(m&&m.target)pts.push(m.target);
  if(liveFix())pts.push({lat:NAV.lat,lon:NAV.lon});
  if(!lineOnly)pts.push(...CRS.wpts,CRS.finA||CRS.pinA,CRS.finB||CRS.pinB);
  let sLat=Infinity,nLat=-Infinity,wLon=Infinity,eLon=-Infinity;
  pts.forEach(p=>{sLat=Math.min(sLat,p.lat);nLat=Math.max(nLat,p.lat);wLon=Math.min(wLon,p.lon);eLon=Math.max(eLon,p.lon);});
  const padLa=Math.max((nLat-sLat)*0.3,0.0005),padLo=Math.max((eLon-wLon)*0.3,0.0006);
  // Reserve enough room for controls even on the shortest phone layout.
  const topPadding=(nLat-sLat+2*padLa)*48/Math.max(100,H-48);
  const b={s:sLat-padLa,n:nLat+padLa+topPadding,w:wLon-padLo,e:eLon+padLo};
  const pp=(lat,lon)=>proj(lat,lon,b,W,H,startView);
  G('startBase').textContent=VIEW.map?'Map on':'Map off';
  G('startFit').textContent=lineOnly?'Full course':'Start line';
  paintTiles(x,b,W,H,startView,G('startTiles'));
  // faint grid / true north
  x.strokeStyle='rgba(0,212,170,0.06)';x.lineWidth=1;
  for(let gx=0;gx<W;gx+=38){x.beginPath();x.moveTo(gx,0);x.lineTo(gx,H);x.stroke();}
  for(let gy=0;gy<H;gy+=38){x.beginPath();x.moveTo(0,gy);x.lineTo(W,gy);x.stroke();}
  x.fillStyle='rgba(0,212,170,0.45)';x.font='bold 10px var(--mono)';x.textAlign='left';x.textBaseline='top';x.fillText('N↑',7,7);

  // wind vector
  if(WIND.twd!=null){
    const r=WIND.twd*Math.PI/180, ox=W-38, oy=48, len=32;
    x.strokeStyle='rgba(245,166,35,0.72)';x.lineWidth=2;x.setLineDash([5,4]);
    x.beginPath();x.moveTo(ox-Math.sin(r)*len,oy+Math.cos(r)*len);x.lineTo(ox,oy);x.stroke();x.setLineDash([]);
    x.fillStyle='rgba(245,166,35,0.85)';x.font='9px var(--mono)';x.textAlign='center';x.fillText(Math.round(WIND.twd)+'°',ox,oy+8);
  }

  // start line
  const A=pp(CRS.pinA.lat,CRS.pinA.lon),B=pp(CRS.pinB.lat,CRS.pinB.lon);
  x.strokeStyle='rgba(245,166,35,0.85)';x.lineWidth=3;x.beginPath();x.moveTo(A.x,A.y);x.lineTo(B.x,B.y);x.stroke();
  function buoy(pt,lbl,col='#f5a623'){
    x.fillStyle=col;x.strokeStyle='rgba(0,0,0,0.5)';x.lineWidth=1;x.beginPath();x.arc(pt.x,pt.y,9,0,2*Math.PI);x.fill();x.stroke();
    x.fillStyle='#000';x.font='bold 9px var(--mono)';x.textAlign='center';x.textBaseline='middle';x.fillText(lbl,pt.x,pt.y+0.5);
  }
  buoy(A,'A');buoy(B,'B');

  // target start point
  if(target){
    const st=pp(target.lat,target.lon);
    x.strokeStyle='rgba(61,220,132,0.95)';x.lineWidth=3;x.beginPath();x.arc(st.x,st.y,15,0,2*Math.PI);x.stroke();
    x.fillStyle='#3ddc84';x.beginPath();x.arc(st.x,st.y,5,0,2*Math.PI);x.fill();
    x.fillStyle='rgba(61,220,132,0.95)';x.font='bold 10px var(--mono)';x.textAlign='center';x.textBaseline='bottom';x.fillText('START',st.x,st.y-18);
  }

  // first mark and post-start heading/path
  if(!lineOnly){
    for(const w of CRS.wpts.slice(1))buoy(pp(w.lat,w.lon),w.label,'#00d4aa');
    if(CRS.finA&&CRS.finB){
      const a=pp(CRS.finA.lat,CRS.finA.lon),b=pp(CRS.finB.lat,CRS.finB.lon);
      x.strokeStyle='#4a9eff';x.lineWidth=3;x.beginPath();x.moveTo(a.x,a.y);x.lineTo(b.x,b.y);x.stroke();
      buoy(a,'F','#4a9eff');buoy(b,'F','#4a9eff');
    }
  }
  if(!lineOnly&&CRS.wpts[0]){
    const mk=pp(CRS.wpts[0].lat,CRS.wpts[0].lon);buoy(mk,CRS.wpts[0].label||'1','#00d4aa');
    if(m&&m.target){
      const st=pp(m.target.lat,m.target.lon);
      x.strokeStyle='rgba(0,212,170,0.35)';x.lineWidth=2;x.setLineDash([7,5]);x.beginPath();x.moveTo(st.x,st.y);x.lineTo(mk.x,mk.y);x.stroke();x.setLineDash([]);
      if(m.post&&m.post.path&&m.post.path.length>1){
        x.strokeStyle='rgba(61,220,132,0.78)';x.lineWidth=3;x.setLineDash([11,5]);x.beginPath();
        m.post.path.forEach((p,i)=>{const q=pp(p.lat,p.lon);i?x.lineTo(q.x,q.y):x.moveTo(q.x,q.y);});x.stroke();x.setLineDash([]);
      }
    }
  }

  // boat to target line and boat glyph
  if(liveFix()&&!m)positionDot(x,pp(NAV.lat,NAV.lon));
  if(m&&liveFix()){
    const bp=pp(NAV.lat,NAV.lon),st=pp(m.target.lat,m.target.lon);
    x.strokeStyle=m.burn<0?'rgba(232,64,64,0.8)':m.burn<12?'rgba(245,166,35,0.8)':'rgba(0,212,170,0.75)';
    x.lineWidth=3;x.setLineDash([5,5]);x.beginPath();x.moveTo(bp.x,bp.y);x.lineTo(st.x,st.y);x.stroke();x.setLineDash([]);
    // heading vector
    const hdg=displayBearing();
    if(Number.isFinite(hdg)){
      const r=hdg*Math.PI/180, len=42;
      x.strokeStyle='rgba(0,212,170,0.95)';x.lineWidth=2;x.beginPath();x.moveTo(bp.x,bp.y);x.lineTo(bp.x+Math.sin(r)*len,bp.y-Math.cos(r)*len);x.stroke();
    }
    // boat
    if(hdg==null){positionDot(x,bp);x.restore();return;}
    x.save();x.translate(bp.x,bp.y);x.rotate(hdg*Math.PI/180);
    x.shadowColor='#00d4aa';x.shadowBlur=12;x.fillStyle='#00d4aa';
    x.beginPath();x.moveTo(0,-15);x.quadraticCurveTo(7,0,5,12);x.lineTo(0,9);x.lineTo(-5,12);x.quadraticCurveTo(-7,0,0,-15);x.closePath();x.fill();
    x.shadowBlur=0;x.fillStyle='white';x.beginPath();x.arc(0,-2,2,0,2*Math.PI);x.fill();x.restore();
  }

  // Timing and instructions are displayed once, outside the chart.
  x.restore();
}
// ── SHIFT GRAPH ───────────────────────────────────────────
function drawShiftGraph(){
  const c=G('cvShift'),W=c.parentElement.clientWidth,H=44;
  c.width=W*devicePixelRatio;c.height=H*devicePixelRatio;
  c.style.width=W+'px';c.style.height=H+'px';
  const x=c.getContext('2d');x.scale(devicePixelRatio,devicePixelRatio);x.clearRect(0,0,W,H);
  const h=WIND.hist;
  if(h.length<2){x.fillStyle='rgba(58,85,112,0.5)';x.font='8px var(--mono)';x.textAlign='center';x.textBaseline='middle';x.fillText('NO WIND HISTORY',W/2,H/2);return;}
  const twds=h.map(e=>e.twd),mn=Math.min(...twds)-3,mx=Math.max(...twds)+3;
  const sc=v=>(H-6)-(v-mn)/(mx-mn)*(H-8)+3;
  const avg=twds.reduce((a,b)=>a+b,0)/twds.length;
  x.strokeStyle='rgba(0,212,170,0.1)';x.lineWidth=1;x.beginPath();x.moveTo(0,sc(avg));x.lineTo(W,sc(avg));x.stroke();
  const g=x.createLinearGradient(0,0,0,H);g.addColorStop(0,'rgba(245,166,35,0.18)');g.addColorStop(1,'rgba(245,166,35,0)');
  x.fillStyle=g;x.beginPath();x.moveTo(0,H);
  h.forEach((e,i)=>{const px=i/(h.length-1)*W;i===0?x.lineTo(px,sc(e.twd)):x.lineTo(px,sc(e.twd));});
  x.lineTo(W,H);x.closePath();x.fill();
  x.strokeStyle='rgba(245,166,35,0.85)';x.lineWidth=2;x.beginPath();
  h.forEach((e,i)=>{const px=i/(h.length-1)*W;i===0?x.moveTo(px,sc(e.twd)):x.lineTo(px,sc(e.twd));});
  x.stroke();
  const last=h[h.length-1];x.fillStyle='#f5a623';x.beginPath();x.arc(W,sc(last.twd),3,0,2*Math.PI);x.fill();
}

// ── WIND ROSE ─────────────────────────────────────────────
function drawWindRose(){
  const c=G('cvWind'),x=c.getContext('2d'),W=48,cx=24,cy=24,r=19;
  x.clearRect(0,0,W,W);x.fillStyle='rgba(3,8,15,0.88)';x.beginPath();x.arc(cx,cy,r,0,2*Math.PI);x.fill();
  x.strokeStyle='rgba(0,212,170,0.1)';x.lineWidth=1;x.beginPath();x.arc(cx,cy,r,0,2*Math.PI);x.stroke();
  if(WIND.twd==null){x.fillStyle='rgba(58,85,112,0.8)';x.font='7px var(--mono)';x.textAlign='center';x.textBaseline='middle';x.fillText('NO WND',cx,cy);return;}
  // Arrow points FROM wind source TOWARD center (where wind is coming from)
  // rad = direction wind comes FROM, converted to canvas angle
  const rad=(WIND.twd-90)*Math.PI/180;
  const sx=cx+Math.cos(rad)*r*0.78,sy=cy+Math.sin(rad)*r*0.78; // start at source edge
  x.strokeStyle='#f5a623';x.lineWidth=2;x.beginPath();x.moveTo(sx,sy);x.lineTo(cx,cy);x.stroke();
  // Arrowhead at center pointing toward center (wind direction)
  const aRad=rad+Math.PI; // flip: arrowhead points away from source = into wind
  x.save();x.translate(cx,cy);x.rotate(aRad+Math.PI/2);x.fillStyle='#f5a623';
  x.beginPath();x.moveTo(0,0);x.lineTo(-3,7);x.lineTo(3,7);x.closePath();x.fill();x.restore();
  // Barbs along the shaft
  const barbs=Math.min(Math.round((WIND.tws||0)/5),5);
  for(let b=0;b<barbs;b++){const bt=0.18+b*0.14,bx=sx+(cx-sx)*bt,by=sy+(cy-sy)*bt,p=rad-Math.PI/2;x.strokeStyle='rgba(245,166,35,0.6)';x.lineWidth=1.5;x.beginPath();x.moveTo(bx,by);x.lineTo(bx+Math.cos(p)*6,by+Math.sin(p)*6);x.stroke();}
}

// ── RACE CHART ────────────────────────────────────────────
function renderChart(){return safeRun('renderChart',renderChartCore);}
function renderChartCore(){
  const b=getBounds();autoFit(b);
  const W=cvM.width/devicePixelRatio,H=cvM.height/devicePixelRatio;
  if(b)renderTiles(b,W,H);
  else{ctxT.save();ctxT.scale(devicePixelRatio,devicePixelRatio);ctxT.clearRect(0,0,W,H);ctxT.restore();}
  ctxM.save();ctxM.scale(devicePixelRatio,devicePixelRatio);ctxM.clearRect(0,0,W,H);
  if(!b){
    ctxM.fillStyle='#050d18';ctxM.fillRect(0,0,W,H);
    ctxM.fillStyle='rgba(0,212,170,0.13)';ctxM.font='700 14px var(--cond)';
    ctxM.textAlign='center';ctxM.textBaseline='middle';
    ctxM.fillText('COURSE \u2192 DEMO to begin',W/2,H/2);
    ctxM.restore();return;
  }
  const pp=(la,lo)=>proj(la,lo,b,W,H);
  ctxM.fillStyle='rgba(3,8,15,0.32)';ctxM.fillRect(0,0,W,H);
  const tac=tactics();
  const tmk=activeMark()||(CRS.wpts[0]??null);
  // Wind corridor
  const chartWind=optPath[1]?.windFrom??WIND.twd;
  if(chartWind!=null&&tmk){
    const mk=pp(tmk.lat,tmk.lon),rad=(chartWind+180)*Math.PI/180,len=Math.max(W,H)*0.65,hw=44;
    const px=Math.cos(rad),py=-Math.sin(rad),ox=-py,oy=px;
    ctxM.save();const g=ctxM.createLinearGradient(mk.x,mk.y,mk.x+px*len,mk.y+py*len);
    g.addColorStop(0,'rgba(0,212,170,0.05)');g.addColorStop(1,'rgba(0,212,170,0)');
    ctxM.fillStyle=g;ctxM.beginPath();
    ctxM.moveTo(mk.x+ox*hw,mk.y+oy*hw);ctxM.lineTo(mk.x+px*len+ox*hw,mk.y+py*len+oy*hw);
    ctxM.lineTo(mk.x+px*len-ox*hw,mk.y+py*len-oy*hw);ctxM.lineTo(mk.x-ox*hw,mk.y-oy*hw);
    ctxM.closePath();ctxM.fill();ctxM.restore();
  }
  // Laylines
  if(!previewPlan()&&tac&&tac.leg==='upwind'&&tmk){
    const mk=pp(tmk.lat,tmk.lon),len=Math.max(W,H)*1.6;
    ctxM.setLineDash([4,6]);ctxM.lineWidth=1.5;
    ctxM.strokeStyle='rgba(61,220,132,0.2)';const sR=tac.layS*Math.PI/180;
    ctxM.beginPath();ctxM.moveTo(mk.x,mk.y);ctxM.lineTo(mk.x+Math.sin(sR)*len,mk.y-Math.cos(sR)*len);ctxM.stroke();
    ctxM.strokeStyle='rgba(232,64,64,0.2)';const pR=tac.layP*Math.PI/180;
    ctxM.beginPath();ctxM.moveTo(mk.x,mk.y);ctxM.lineTo(mk.x+Math.sin(pR)*len,mk.y-Math.cos(pR)*len);ctxM.stroke();
    ctxM.setLineDash([]);
  }
  // ── FULL COURSE OVERVIEW LINE ──
  // Show the straight course outline only until a sailing route exists.
  if(!optPath.length){
    const coursePts=[];
    if(CRS.pinA&&CRS.pinB)coursePts.push({lat:(CRS.pinA.lat+CRS.pinB.lat)/2,lon:(CRS.pinA.lon+CRS.pinB.lon)/2,type:'start'});
    CRS.wpts.forEach((w,i)=>coursePts.push({lat:w.lat,lon:w.lon,type:'wpt',idx:i}));
    const fa=CRS.finA??CRS.pinA,fb2=CRS.finB??CRS.pinB;
    if(fa&&fb2)coursePts.push({lat:(fa.lat+fb2.lat)/2,lon:(fa.lon+fb2.lon)/2,type:'finish'});
    if(coursePts.length>1){
      // Thin ghost line — full course
      ctxM.strokeStyle='rgba(0,212,170,0.18)';ctxM.lineWidth=1.5;ctxM.setLineDash([4,6]);
      ctxM.beginPath();
      coursePts.forEach((p,i)=>{const pp2=pp(p.lat,p.lon);i===0?ctxM.moveTo(pp2.x,pp2.y):ctxM.lineTo(pp2.x,pp2.y);});
      ctxM.stroke();ctxM.setLineDash([]);
      // Label each leg with distance
      for(let i=0;i<coursePts.length-1;i++){
        const a=coursePts[i],b2=coursePts[i+1];
        const pa=pp(a.lat,a.lon),pb=pp(b2.lat,b2.lon);
        const mx=(pa.x+pb.x)/2,my=(pa.y+pb.y)/2;
        const dist=haversine(a.lat,a.lon,b2.lat,b2.lon)/1852;
        if(dist>0.05){
          ctxM.fillStyle='rgba(0,212,170,0.45)';
          ctxM.font='8px var(--mono)';ctxM.textAlign='center';ctxM.textBaseline='middle';
          ctxM.fillText(dist.toFixed(2)+'nm',mx,my);
        }
      }
    }
  }
  // ── OPTIMAL PATH ──
  if(optPath.length>1){
    const instr=routeFirstInstruction();
    const routeSide=instr&&instr.side?instr.side:(tac&&tac.best);
    const col=routeSide==='stbd'?'#3ddc84':routeSide==='port'?'#e84040':routeSide==='reach'?'#4a9eff':'#00d4aa';
    ctxM.strokeStyle=col;ctxM.lineWidth=3.5;ctxM.setLineDash([11,5]);
    ctxM.beginPath();optPath.forEach((pt,i)=>{const pp2=pp(pt.lat,pt.lon);i===0?ctxM.moveTo(pp2.x,pp2.y):ctxM.lineTo(pp2.x,pp2.y);});
    ctxM.stroke();ctxM.setLineDash([]);
    // T/G markers
    optPath.filter(pt=>pt.type==='tack'||pt.type==='gybe').forEach(pt=>{
      const pp2=pp(pt.lat,pt.lon),r2=sr(9);
      ctxM.fillStyle=col;ctxM.strokeStyle=col==='#00d4aa'?'#03080f':'rgba(0,0,0,0.7)';ctxM.lineWidth=2;
      ctxM.beginPath();ctxM.arc(pp2.x,pp2.y,r2,0,2*Math.PI);ctxM.fill();ctxM.stroke();
      ctxM.fillStyle='#000';ctxM.font=`bold ${Math.max(8,Math.round(r2))}px var(--mono)`;
      ctxM.textAlign='center';ctxM.textBaseline='middle';
      ctxM.fillText(pt.type==='tack'?'T':'G',pp2.x,pp2.y+0.5);
    });
  }
  // Telemetry colored dots (performance trail)
  if(TELEM.samples.length>1){
    // v08.58 PERF FIX: only draw the most recent TELEM_TRAIL_MAX dots. Drawing
    // the full buffer every frame scaled render cost with session length.
    const trail=TELEM.samples.length>TELEM_TRAIL_MAX?TELEM.samples.slice(-TELEM_TRAIL_MAX):TELEM.samples;
    trail.forEach((s,i)=>{
      if(!s.lat)return;
      const pp2=pp(s.lat,s.lon);
      const eff=s.eff_pct;
      const col=eff==null?'rgba(58,85,112,0.6)':eff>=90?'rgba(61,220,132,0.8)':eff>=70?'rgba(245,166,35,0.8)':'rgba(232,64,64,0.8)';
      ctxM.fillStyle=col;ctxM.beginPath();ctxM.arc(pp2.x,pp2.y,sr(3.5),0,2*Math.PI);ctxM.fill();
    });
  }
  // Breadcrumbs
  if(NAV.track.length>1){
    ctxM.strokeStyle='rgba(0,212,170,0.22)';ctxM.lineWidth=2;
    ctxM.beginPath();NAV.track.forEach((pt,i)=>{const pp2=pp(pt.lat,pt.lon);i===0?ctxM.moveTo(pp2.x,pp2.y):ctxM.lineTo(pp2.x,pp2.y);});ctxM.stroke();
    ctxM.fillStyle='rgba(0,212,170,0.18)';
    NAV.track.filter((_,i)=>i%8===0).forEach(pt=>{const pp2=pp(pt.lat,pt.lon);ctxM.beginPath();ctxM.arc(pp2.x,pp2.y,sr(1.5),0,2*Math.PI);ctxM.fill();});
  }
  // Start line
  if(CRS.pinA&&CRS.pinB){
    const a=pp(CRS.pinA.lat,CRS.pinA.lon),bpt=pp(CRS.pinB.lat,CRS.pinB.lon);
    ctxM.strokeStyle='rgba(245,166,35,0.7)';ctxM.lineWidth=2.5;
    ctxM.beginPath();ctxM.moveTo(a.x,a.y);ctxM.lineTo(bpt.x,bpt.y);ctxM.stroke();
    drawBuoy(a.x,a.y,'square','#f5a623','A');drawBuoy(bpt.x,bpt.y,'circle','#f5a623','B');
  }
  // Marks
  CRS.wpts.forEach((w,i)=>{
    const wp=pp(w.lat,w.lon),isAct=i===CRS.activeMark,col2=isAct?'#00d4aa':'#ffdf00';
    drawBuoy(wp.x,wp.y,'diamond',col2,w.label);
    if(isAct){ctxM.strokeStyle='rgba(0,212,170,0.45)';ctxM.lineWidth=2;ctxM.beginPath();ctxM.arc(wp.x,wp.y,sr(16),0,2*Math.PI);ctxM.stroke();}
    if(w.rounding!=='none'){
      ctxM.fillStyle=w.rounding==='port'?'rgba(232,64,64,0.7)':'rgba(61,220,132,0.7)';
      ctxM.font=`${Math.max(10,Math.round(sr(11)))}px sans-serif`;
      ctxM.textAlign='center';ctxM.textBaseline='middle';
      ctxM.fillText(w.rounding==='port'?'\u21ba':'\u21bb',wp.x+sr(12),wp.y-sr(12));
    }
  });
  // Finish
  const fa=CRS.finA??CRS.pinA,fb2=CRS.finB??CRS.pinB;
  if(fa&&fb2&&CRS.activeMark>=CRS.wpts.length-1){
    const fpa=pp(fa.lat,fa.lon),fpb=pp(fb2.lat,fb2.lon);
    ctxM.strokeStyle='rgba(74,158,255,0.8)';ctxM.lineWidth=2.5;ctxM.setLineDash([6,4]);
    ctxM.beginPath();ctxM.moveTo(fpa.x,fpa.y);ctxM.lineTo(fpb.x,fpb.y);ctxM.stroke();ctxM.setLineDash([]);
    ctxM.fillStyle='rgba(74,158,255,0.7)';ctxM.font='11px var(--cond)';
    ctxM.textAlign='left';ctxM.textBaseline='bottom';ctxM.fillText('FINISH',Math.min(fpa.x,fpb.x),Math.min(fpa.y,fpb.y)-3);
  }
  // Boat
  if(liveFix()){const bp=pp(NAV.lat,NAV.lon),dir=displayBearing();if(dir==null)positionDot(ctxM,bp);else drawBoat(bp.x,bp.y,dir*Math.PI/180);}
  if(VIEW.dev)drawDevOverlay(b,W,H,pp);
  // N + scale
  ctxM.fillStyle='rgba(0,212,170,0.4)';ctxM.font='bold 10px var(--mono)';
  ctxM.textAlign='left';ctxM.textBaseline='top';ctxM.fillText('N\u2191',7,7);
  const lS=(b.n-b.s)/VIEW.scale,nmS=lS*60;
  const bNM=nmS<0.2?0.05:nmS<0.8?0.1:nmS<3?0.5:1,bPx=(bNM/nmS)*H;
  ctxM.strokeStyle='rgba(255,255,255,0.25)';ctxM.lineWidth=2;
  ctxM.beginPath();ctxM.moveTo(7,H-18);ctxM.lineTo(7+bPx,H-18);ctxM.stroke();
  ctxM.fillStyle='rgba(255,255,255,0.3)';ctxM.font='8px var(--mono)';ctxM.textBaseline='bottom';
  ctxM.fillText(bNM.toFixed(2)+' NM',7,H-5);
  ctxM.restore();
}

function drawDevOverlay(b,W,H,pp){
  // v08.36 DEV: visual invariant overlay. When HDG equals CTS, the cyan
  // heading vector, green CTS vector, and white active-route vector should sit
  // on top of each other. This catches true/map/canvas reference-frame bugs.
  const origin=(NAV.lat!=null&&NAV.lon!=null)?pp(NAV.lat,NAV.lon):{x:W/2,y:H/2};
  const len=Math.max(46,Math.min(W,H)*0.18);
  function vec(brg,col,label,w=3,dash=null){
    if(!Number.isFinite(brg))return;
    const r=normA(brg)*Math.PI/180;
    const x2=origin.x+Math.sin(r)*len;
    const y2=origin.y-Math.cos(r)*len;
    ctxM.save();ctxM.strokeStyle=col;ctxM.fillStyle=col;ctxM.lineWidth=w;
    if(dash)ctxM.setLineDash(dash);
    ctxM.beginPath();ctxM.moveTo(origin.x,origin.y);ctxM.lineTo(x2,y2);ctxM.stroke();ctxM.setLineDash([]);
    // arrow head
    const ah=8,ang=Math.atan2(y2-origin.y,x2-origin.x);
    ctxM.beginPath();ctxM.moveTo(x2,y2);
    ctxM.lineTo(x2-ah*Math.cos(ang-0.45),y2-ah*Math.sin(ang-0.45));
    ctxM.lineTo(x2-ah*Math.cos(ang+0.45),y2-ah*Math.sin(ang+0.45));
    ctxM.closePath();ctxM.fill();
    ctxM.font='8px var(--mono)';ctxM.textAlign='center';ctxM.textBaseline='bottom';
    ctxM.fillText(label+' '+Math.round(normA(brg))+'°',x2,y2-4);
    ctxM.restore();
  }
  const instr=routeFirstInstruction();
  const cts=instr&&Number.isFinite(instr.hdg)?instr.hdg:null;
  const routeBrg=(optPath&&optPath.length>1)?brng(optPath[0].lat,optPath[0].lon,optPath[1].lat,optPath[1].lon):null;
  const tm=activeMark();
  const brgMark=(tm&&NAV.lat!=null&&NAV.lon!=null)?brng(NAV.lat,NAV.lon,tm.lat,tm.lon):null;
  vec(NAV.hdg??NAV.cog,'rgba(0,212,170,0.95)','HDG',4);
  vec(cts,'rgba(61,220,132,0.95)','CTS',3,[7,4]);
  vec(routeBrg,'rgba(255,255,255,0.9)','ROUTE',2,[3,3]);
  vec(brgMark,'rgba(245,166,35,0.9)','BRG',2,[2,6]);
  vec(WIND.twd,'rgba(232,64,64,0.9)','TWD',2,[10,5]);
  // On-screen error box
  const hdg=NAV.hdg??NAV.cog;
  const err=(Number.isFinite(hdg)&&Number.isFinite(cts))?angDiff(hdg,cts):null;
  const routeErr=(Number.isFinite(cts)&&Number.isFinite(routeBrg))?angDiff(routeBrg,cts):null;
  ctxM.save();
  const lines=[
    'DEV VALIDATION',
    'HDG '+(Number.isFinite(hdg)?Math.round(hdg)+'°':'--')+'  CTS '+(Number.isFinite(cts)?Math.round(cts)+'°':'--'),
    'STEER ERR '+(Number.isFinite(err)?(err>0?'R ':'L ')+Math.abs(Math.round(err))+'°':'--'),
    'ROUTE↔CTS '+(Number.isFinite(routeErr)?Math.round(routeErr)+'°':'--')
  ];
  const x=7,y=29,w=120,h=lines.length*12+8;
  ctxM.fillStyle='rgba(3,8,15,0.78)';ctxM.strokeStyle='rgba(245,166,35,0.45)';ctxM.lineWidth=1;
  ctxM.beginPath();ctxM.rect(x,y,w,h);ctxM.fill();ctxM.stroke();
  ctxM.font='8px var(--mono)';ctxM.textAlign='left';ctxM.textBaseline='top';
  lines.forEach((t,i)=>{ctxM.fillStyle=i===0?'#f5a623':'rgba(204,224,240,0.88)';ctxM.fillText(t,x+6,y+5+i*12);});
  ctxM.restore();
}

function drawBuoy(x,y,shape,col,lbl){
  const r=sr(8);ctxM.fillStyle=col;ctxM.strokeStyle='rgba(0,0,0,0.45)';ctxM.lineWidth=1;
  if(shape==='circle'){ctxM.beginPath();ctxM.arc(x,y,r,0,2*Math.PI);ctxM.fill();ctxM.stroke();}
  else if(shape==='square'){ctxM.beginPath();ctxM.rect(x-r,y-r,r*2,r*2);ctxM.fill();ctxM.stroke();}
  else{const s=r*1.2;ctxM.beginPath();ctxM.moveTo(x,y-s);ctxM.lineTo(x+s,y);ctxM.lineTo(x,y+s);ctxM.lineTo(x-s,y);ctxM.closePath();ctxM.fill();ctxM.stroke();}
  ctxM.fillStyle='#000';ctxM.font=`bold ${Math.max(7,Math.round(r))}px var(--mono)`;ctxM.textAlign='center';ctxM.textBaseline='middle';ctxM.fillText(lbl,x,y+0.5);
}
function drawBoat(x,y,hdgRad){
  const sc2=Math.max(1,Math.sqrt(VIEW.scale)*0.8);
  ctxM.save();ctxM.translate(x,y);ctxM.rotate(hdgRad);ctxM.scale(sc2,sc2);
  ctxM.shadowColor='#00d4aa';ctxM.shadowBlur=16;ctxM.fillStyle='#00d4aa';
  ctxM.beginPath();ctxM.moveTo(0,-16);ctxM.quadraticCurveTo(7,0,5,13);ctxM.lineTo(0,10);ctxM.lineTo(-5,13);ctxM.quadraticCurveTo(-7,0,0,-16);ctxM.closePath();ctxM.fill();
  ctxM.shadowBlur=0;ctxM.fillStyle='rgba(255,255,255,0.95)';ctxM.beginPath();ctxM.arc(0,-2,2.5,0,2*Math.PI);ctxM.fill();
  ctxM.restore();
}

// ── MATH ──────────────────────────────────────────────────
function normA(a){return TacticianCore.normalizeAngle(a)}
// Preserve the legacy argument convention: signed turn from a to b.
function angDiff(a,b){return TacticianCore.angleDifference(b,a)}
function fmtT(s){if(!isFinite(s))return'--:--';const sg=s<0?'-':'';s=Math.abs(Math.round(s));return`${sg}${Math.floor(s/60)}:${String(s%60).padStart(2,'0')}`}
function haversine(a,b,c,d){return TacticianCore.distanceMeters({lat:a,lon:b},{lat:c,lon:d})}
function brng(a,b,c,d){return TacticianCore.bearingDegrees({lat:a,lon:b},{lat:c,lon:d})}
function midLL(a,b){return TacticianCore.midpoint(a,b)}
// ll2xy: midpoint-corrected equirectangular projection. Uses (ref+pt)/2 latitude
// for cosine scaling, significantly reducing east-west error on legs >0.5nm.
function ll2xy(ref,pt){
  const local=TacticianCore.localMeters(ref,pt);
  return local?{x:local.east,y:local.north}:null;
}

// ── EDIT MARK ────────────────────────────────────────────
let _editTarget=null; // {type:'pinA'|'pinB'|'finA'|'finB'|'wpt', idx?:number}
function openEdit(type, idx){
  _editTarget={type,idx};
  const popup=G('editPopup'),rndRow=G('editRndRow');
  let lat,lon,rnd=null,title='';
  if(type==='pinA'){lat=CRS.pinA?.lat;lon=CRS.pinA?.lon;title='EDIT PIN A';}
  else if(type==='pinB'){lat=CRS.pinB?.lat;lon=CRS.pinB?.lon;title='EDIT PIN B';}
  else if(type==='finA'){lat=CRS.finA?.lat;lon=CRS.finA?.lon;title='EDIT FINISH A';}
  else if(type==='finB'){lat=CRS.finB?.lat;lon=CRS.finB?.lon;title='EDIT FINISH B';}
  else if(type==='wpt'){const w=CRS.wpts[idx];lat=w.lat;lon=w.lon;rnd=w.rounding;title='EDIT MARK '+w.label;}
  G('editTitle').textContent=title;
  G('editLat').value=lat?.toFixed(6)||'';
  G('editLon').value=lon?.toFixed(6)||'';
  rndRow.style.display=rnd!==null?'block':'none';
  if(rnd!==null)G('editRnd').value=rnd;
  popup.classList.add('open');
}
function closeEdit(){G('editPopup').classList.remove('open');_editTarget=null;}
function gpsToEdit(){if(!liveFix()){toast(sensorsOn?'Waiting for GPS…':'Tap Sensors first');return;}G('editLat').value=NAV.lat.toFixed(6);G('editLon').value=NAV.lon.toFixed(6);}
function saveEditMark(){
  if(!_editTarget)return;
  const lat=parseFloat(G('editLat').value),lon=parseFloat(G('editLon').value);
  if(!courseV2ValidLat(lat)||!courseV2ValidLon(lon)){toast('Check latitude and longitude');return;}
  const {type,idx}=_editTarget;
  if(type==='pinA')CRS.pinA={lat,lon};
  else if(type==='pinB')CRS.pinB={lat,lon};
  else if(type==='finA')CRS.finA={lat,lon};
  else if(type==='finB')CRS.finB={lat,lon};
  else if(type==='wpt'){CRS.wpts[idx].lat=lat;CRS.wpts[idx].lon=lon;CRS.wpts[idx].rounding=G('editRnd').value;}
  closeEdit();invalidateBrief();saveState();dirty=true;refreshOptPath();
  toast('Mark updated');
}

// ── DOM HELPERS ───────────────────────────────────────────
function G(id){return document.getElementById(id)}
function pill(id,s){G(id).className='pill'+(s?' '+s:'')}
function toast(msg){const t=G('toast');t.textContent=msg;t.classList.add('show');setTimeout(()=>t.classList.remove('show'),2600)}
function openModal(id){
  if(id==='mTimer'){
    G('cancelClock').hidden=!RACE.on&&!RACE.finishedAt;
    G('cancelClock').textContent=RACE.started?'Reset race':'Cancel countdown';
  }
  if(mapPlacement)cancelMapPlacement();
  if(id==='mWind')renderWsrcList();
  if(id==='mCourse')beginCourseEdit();
  G(id).classList.add('open');
}
function closeModal(id){G(id).classList.remove('open')}
function mTab(mid,tab){document.querySelectorAll(`#${mid} .tp`).forEach(p=>p.classList.remove('on'));document.querySelectorAll(`#${mid} .mtab`).forEach(t=>t.classList.remove('on'));G(`${mid}-${tab}`).classList.add('on');document.querySelectorAll(`#${mid} .mtab`).forEach(t=>{if(t.getAttribute('onclick')?.includes(`'${tab}'`))t.classList.add('on');});}
document.querySelectorAll('.modal-bg').forEach(bg=>bg.addEventListener('click',e=>{
  if(e.target!==bg)return;
  if(bg.id==='mCourse')cancelCourseEdit();
  else bg.classList.remove('open');
}));



// ── v07 REFERENCE ROUTE CORE ─────────────────────────────
// Clean deterministic router ported from reference_router.py.
// Geometry first: bearing to mark is the source of truth for direct/fetch.
// Polar only estimates speed/ETA. Candidate generation is direct + one maneuver.
const REF_GRID_DEG=2;
function refSide(hdg){return tackFromCourse(hdg);} // negative signed TWA = STBD per app convention
function refAbsTwa(twd,hdg){return Math.abs(angDiff(twd,hdg));}
function refVec(h){const r=h*Math.PI/180;return{x:Math.sin(r),y:Math.cos(r)};}
function refLLToXYnm(lat,lon,lat0,lon0){
  const x=(lon-lon0)*60*Math.cos(((lat+lat0)/2)*Math.PI/180);
  const y=(lat-lat0)*60;
  return{x,y};
}
function refXYnmToLL(x,y,lat0,lon0){
  const lat=lat0+y/60;
  const lon=lon0+x/(60*Math.cos(((lat+lat0)/2)*Math.PI/180));
  return{lat,lon};
}
function refSolveIntersection(mx,my,h1,h2){
  const v1=refVec(h1),v2=refVec(h2);
  const det=v1.x*v2.y-v2.x*v1.y;
  if(Math.abs(det)<1e-9)return null;
  const u=(mx*v2.y-v2.x*my)/det;
  const v=(v1.x*my-mx*v1.y)/det;
  if(u<=0||v<=0)return null;
  return{d1:u,d2:v}; // nm along h1 and h2
}
function refPolarSpeed(hdg,tws){return pBSP(refAbsTwa(WIND.twd,hdg),tws);}
function refCandidateScore(path,planner,label,mode){
  if(!path||path.length<2||WIND.twd==null)return null;
  const tws=WIND.tws||10;
  let eta=0,dist=0,tacks=0,gybes=0,minBoard=Infinity;
  for(let i=0;i<path.length-1;i++){
    const a=path[i],b=path[i+1];
    const dM=haversine(a.lat,a.lon,b.lat,b.lon);
    const h=brng(a.lat,a.lon,b.lat,b.lon);
    const sp=refPolarSpeed(h,tws);
    if(!isFinite(sp)||sp<=0.05||!isFinite(dM)||dM<0.1)return null;
    eta+=dM/(sp*0.514444);dist+=dM;minBoard=Math.min(minBoard,dM);
    if(b.type==='tack'){eta+=CRS.tackDur;tacks++;}
    if(b.type==='gybe'){eta+=Math.max(8,CRS.tackDur*0.6);gybes++;}
  }
  const rh=haversine(path[0].lat,path[0].lon,path[path.length-1].lat,path[path.length-1].lon);
  const avgVmg=rh/(eta||1)/0.514444;
  const maneuverCount=tacks+gybes;
  const minBoardNm=(minBoard===Infinity?0:minBoard/1852);
  const risk=Math.min(1,maneuverCount*0.035+Math.max(0,(dist/Math.max(1,rh))-1.7)*0.35+Math.max(0,0.08-minBoardNm)*1.2);
  const confidence=Math.max(0.15,Math.min(0.95,0.92-risk*0.45-(isWindStale()?0.10:0)));
  const sc={path:clonePath(path),planner,label,etaSec:eta,rawEtaSec:eta,distNm:dist/1852,
            tackCount:tacks,gybeCount:gybes,maneuverCount,avgVmg,minBoardNm,risk,confidence,mode};
  sc.path.meta={planner:'v07-reference-core',source:planner,eta:eta,rawEta:eta,
                leg:mode,label,tacks,gybes,avgVmg,confidence,mode,
                bearing:brng(path[0].lat,path[0].lon,path[path.length-1].lat,path[path.length-1].lon),
                alternatives:[]};
  return sc;
}
function refDirectCandidate(fLat,fLon,toLat,toLon){
  const hdg=brng(fLat,fLon,toLat,toLon);
  const sp=refPolarSpeed(hdg,WIND.tws||10);
  if(!isFinite(sp)||sp<=0.05)return null;
  const side=(refSide(hdg)||'reach').toUpperCase();
  const twa=refAbsTwa(WIND.twd,hdg);
  let mode='direct';
  if(twa<70)mode='fetch';
  else if(twa>110)mode='run';
  else mode='reach';
  const label=(mode==='fetch')?`${side} FETCH`:(mode==='run'?`${side} RUN`:(mode==='reach'?`${side} REACH`:`${side} DIRECT`));
  return refCandidateScore([{lat:fLat,lon:fLon,type:'start'},{lat:toLat,lon:toLon,type:'mark'}],'direct',label,mode);
}
function refOneManeuverCandidates(fLat,fLon,toLat,toLon){
  if(WIND.twd==null||!Object.keys(polarTable).length)return [];
  const tws=WIND.tws||10;
  const m=refLLToXYnm(toLat,toLon,fLat,fLon),dist=Math.hypot(m.x,m.y);
  if(dist<0.05)return [];
  const out=[];
  for(let h1=0;h1<360;h1+=REF_GRID_DEG){
    const sp1=refPolarSpeed(h1,tws);if(!isFinite(sp1)||sp1<=0.05)continue;
    const side1=refSide(h1);
    for(let h2=0;h2<360;h2+=REF_GRID_DEG){
      const side2=refSide(h2);if(side2===side1)continue;
      const sp2=refPolarSpeed(h2,tws);if(!isFinite(sp2)||sp2<=0.05)continue;
      const sol=refSolveIntersection(m.x,m.y,h1,h2);if(!sol)continue;
      const d1=sol.d1,d2=sol.d2;
      if(d1+d2>Math.max(dist*2.5,dist+2.0))continue;
      // Anti-chatter: ignore toy maneuvers unless the whole leg is tiny.
      if(dist>0.5&&(d1<0.05||d2<0.05))continue;
      const tp=refXYnmToLL(refVec(h1).x*d1,refVec(h1).y*d1,fLat,fLon);
      const type=(refAbsTwa(WIND.twd,brng(fLat,fLon,toLat,toLon))>110)?'gybe':'tack';
      const path=[{lat:fLat,lon:fLon,type:'start'},{lat:tp.lat,lon:tp.lon,type,side:side1,src:'v07-ref'},{lat:toLat,lon:toLon,type:'mark'}];
      const label=`${(side1||'mix').toUpperCase()} 1 ${type.toUpperCase()}`;
      const sc=refCandidateScore(path,'v07',label,type);
      if(sc)out.push(sc);
    }
  }
  // Deduplicate similar first headings / ETA buckets to keep the panel readable.
  const seen=new Set(),ded=[];
  out.sort((a,b)=>a.etaSec-b.etaSec).forEach(sc=>{
    const h=Math.round(pathFirstHeading(sc.path)/REF_GRID_DEG)*REF_GRID_DEG;
    const key=`${sc.label}|${h}|${Math.round(sc.etaSec/15)}`;
    if(seen.has(key))return;seen.add(key);ded.push(sc);
  });
  return ded.slice(0,30);
}
function computeRoutePortfolio(fLat,fLon,toLat,toLon){
  const candidates=[];
  const direct=refDirectCandidate(fLat,fLon,toLat,toLon);
  if(direct)candidates.push(direct);
  candidates.push(...refOneManeuverCandidates(fLat,fLon,toLat,toLon));
  const sorted=candidates.filter(Boolean).sort((a,b)=>a.etaSec-b.etaSec);
  const rec=sorted[0]||null;
  const front=sorted.slice(0,8);
  if(rec){
    rec.path.meta.alternatives=front.slice(0,5).map(r=>({label:r.label,planner:r.planner,etaSec:r.etaSec,maneuvers:r.maneuverCount,confidence:r.confidence}));
  }
  const diag={rawCounts:{direct:direct?1:0,v07:Math.max(0,candidates.length-(direct?1:0)),ga:0,portfolio:0,layline:0},
              scoredCounts:{direct:direct?1:0,v07:Math.max(0,sorted.length-(direct?1:0)),ga:0,portfolio:0,layline:0},
              rejected:0,dupes:0,rawTotal:candidates.length,scoredTotal:sorted.length,frontTotal:front.length,
              frontCounts:{direct:front.filter(r=>r.planner==='direct').length,v07:front.filter(r=>r.planner==='v07').length},
              windScenarios:[],windScenarioWeight:0};
  return{recommended:rec,alternatives:front,all:sorted,diag};
}
function computeCoursePortfolio(fLat,fLon){
  const targets=courseTargets();
  if(!targets.length)return null;
  const firstTarget=targets[0];
  const firstPF=computeRoutePortfolio(fLat,fLon,firstTarget.lat,firstTarget.lon);
  const first=firstPF.recommended||((firstPF.all||[])[0]);
  if(!first)return null;
  let cur={lat:firstTarget.lat,lon:firstTarget.lon};
  let total=first.etaSec,man=first.maneuverCount,conf=first.confidence;
  const legs=[{label:firstTarget.label||'1',score:first,path:first.path,planner:first.planner}];
  let fullPaths=[first.path];
  for(let i=1;i<targets.length;i++){
    const t=targets[i];
    const pf=computeRoutePortfolio(cur.lat,cur.lon,t.lat,t.lon);
    const best=pf.recommended||((pf.all||[])[0]);
    if(!best)break;
    total+=best.etaSec;man+=best.maneuverCount;conf=Math.min(conf,best.confidence);
    legs.push({label:t.label||'FIN',score:best,path:best.path,planner:best.planner});
    fullPaths.push(best.path);cur={lat:t.lat,lon:t.lon};
  }
  routePortfolio=firstPF;
  const fullPath=concatCoursePaths(fullPaths);
  fullPath.meta={...first.path.meta,planner:'v07-course-reference',courseEta:total,course:true,
                 courseLegs:legs.map(l=>({label:l.label,etaSec:l.score.etaSec,maneuvers:l.score.maneuverCount,planner:l.score.planner}))};
  const rec={first,legs,path:fullPath,totalEtaSec:total,maneuverCount:man,confidence:conf,label:`V07 ${first.label}`};
  coursePortfolio={recommended:rec,strategies:[rec],targets,firstPF};
  return coursePortfolio;
}
function computeCourseStrategyPath(fLat,fLon){
  const cp=computeCoursePortfolio(fLat,fLon);
  return cp&&cp.recommended?cp.recommended.path:null;
}
function computePolarMultiTackPath(fLat,fLon,toLat,toLon){
  const cp=computeCourseStrategyPath(fLat,fLon);
  if(cp)return cp;
  const pf=computeRoutePortfolio(fLat,fLon,toLat,toLon);
  routePortfolio=pf;coursePortfolio=null;
  return pf.recommended?pf.recommended.path:null;
}
function routeFirstInstruction(){
  if(!optPath||optPath.length<2||WIND.twd===null)return null;
  const a=optPath[0],b=optPath[1],z=optPath[optPath.length-1];
  if(!a||!b||!z)return null;
  const hdg=brng(a.lat,a.lon,b.lat,b.lon);
  const meta=optPath.meta||{};
  const mode=meta.mode||meta.leg||'route';
  const side=(mode==='reach')?'reach':tackFromCourse(hdg);
  let action='ROUTE';
  if(mode==='fetch')action='FETCH';
  else if(mode==='direct')action='DIRECT';
  else if(mode==='reach')action='REACH';
  else if(mode==='run')action='RUN';
  else if(mode==='gybe')action='GYBE ROUTE';
  else if(mode==='tack')action='TACK ROUTE';
  const vmg=Number.isFinite(meta.avgVmg)?meta.avgVmg:null;
  return{hdg,side,leg:mode,action,vmg,meta};
}


// ══════════════════════════════════════════════════════════════════
// PLAN MODE — Pre-race analysis engine
// ══════════════════════════════════════════════════════════════════

// ── PLAN STATE ────────────────────────────────────────────────────
const PLAN = {
  windMode: 'fixed',  // 'fixed' | 'fetch' | 'osc' | 'zones'
  oscPhase: 'mid',    // 'mid' | 'lift' | 'head'
  startMode: 'mid',   // 'mid' | 'pinA' | 'pinB' | 'gps' | 'custom' | 'optimized'
  start: null,        // custom plan start {lat, lon}
  optStart: null,     // last optimized line start {lat, lon, frac, rank}
  zones: [],          // [{distUpwindNm, halfWidthNm, twd, tws}]
  result: null,       // last computed result
  selectedLeg: null   // v08.49 leg review selection
};
let planStartTapArmed=false;

// ── WIND MODE UI ──────────────────────────────────────────────────
function setPlanWindMode(m){
  if(m!==PLAN.windMode)prepEdited();
  PLAN.windMode=m;
  ['fixed','fetch','osc','zones'].forEach(k=>{
    G('wm-'+k).classList.toggle('on',k===m);
  });
  G('pwf').classList.toggle('on',m==='fixed');
  const fe=G('pwfetch');if(fe)fe.style.display=m==='fetch'?'block':'none';
  G('pwo').classList.toggle('on',m==='osc');
  G('pwz').classList.toggle('on',m==='zones');
  G('planWindLabel').textContent=m.toUpperCase();
  if(m==='fetch')updatePlanFetchStatus();
}

function setOscPhase(p){
  if(p!==PLAN.oscPhase)prepEdited();
  PLAN.oscPhase=p;
  ['mid','lift','head'].forEach(k=>G('oph-'+k).classList.toggle('on',k===p));
}


// ── PLAN START POSITION UI ─────────────────────────────────────────
function setPlanStartMode(m){
  if(m!==PLAN.startMode)prepEdited();
  PLAN.startMode=m;
  ['mid','pinA','pinB','gps','optimized'].forEach(k=>{const el=G('ps-'+k);if(el)el.classList.toggle('on',k===m);});
  const lab=G('planStartLabel');
  if(lab){
    lab.textContent = m==='pinA'?'PIN A':m==='pinB'?'PIN B':m==='gps'?'GPS':m==='custom'?'CUSTOM':m==='optimized'?'OPTIMIZED':'MID LINE';
  }
  const note=G('planStartNote');
  if(note){
    const st=planStartPoint();
    note.textContent=planStartTapArmed ? 'Tap anywhere on the race map to set the plan start — outside the pins is allowed.' : (st ? ('Planner start: '+st.label+' · '+st.lat.toFixed(5)+', '+st.lon.toFixed(5)) : 'Set start line/GPS/custom start before analyzing.');
  }
  const tb=G('tapPlanStartBtn');if(tb){tb.className=planStartTapArmed?'mbtn amb':'mbtn sec';tb.textContent=planStartTapArmed?'Tap Armed':'Tap Map→Start';}
}
function armPlanStartTap(){
  planStartTapArmed=true;
  beginMapPlacement('planStart','plan');
}
function gpsToPlanStart(){
  if(!liveFix()){toast('No fresh GPS position');return;}
  PLAN.start={lat:NAV.lat,lon:NAV.lon,label:'GPS/custom'};
  G('pStartLat').value=NAV.lat.toFixed(6);G('pStartLon').value=NAV.lon.toFixed(6);
  setPlanStartMode('custom');saveState();dirty=true;toast('Plan start set from GPS');
}
function clearPlanStart(){
  planStartTapArmed=false;
  PLAN.start=null;const a=G('pStartLat'),b=G('pStartLon');if(a)a.value='';if(b)b.value='';setPlanStartMode('mid');saveState();dirty=true;toast('Plan start cleared');
}
function planStartPoint(){
  if(PLAN.startMode==='pinA'&&CRS.pinA) return {lat:CRS.pinA.lat,lon:CRS.pinA.lon,label:'Pin A'};
  if(PLAN.startMode==='pinB'&&CRS.pinB) return {lat:CRS.pinB.lat,lon:CRS.pinB.lon,label:'Pin B'};
  if(PLAN.startMode==='gps'&&liveFix()) return {lat:NAV.lat,lon:NAV.lon,label:'GPS'};
  if(PLAN.startMode==='optimized'&&PLAN.optStart&&PLAN.optStart.lat!=null) return {lat:PLAN.optStart.lat,lon:PLAN.optStart.lon,label:PLAN.optStart.label||('Optimized '+Math.round((PLAN.optStart.frac||0)*100)+'%')};
  if(PLAN.startMode==='custom'){
    const lat=parseFloat(G('pStartLat')&&G('pStartLat').value), lon=parseFloat(G('pStartLon')&&G('pStartLon').value);
    if(Number.isFinite(lat)&&Number.isFinite(lon)) return {lat,lon,label:'Custom'};
    if(PLAN.start&&PLAN.start.lat!=null) return {lat:PLAN.start.lat,lon:PLAN.start.lon,label:PLAN.start.label||'Custom'};
  }
  if(CRS.pinA&&CRS.pinB){const m=midLL(CRS.pinA,CRS.pinB);return {lat:m.lat,lon:m.lon,label:'Mid line'};}
  if(liveFix())return {lat:NAV.lat,lon:NAV.lon,label:'GPS fallback'};
  return null;
}

function updatePlanFetchStatus(){
  const el=G('planFetchStatus');
  if(!el)return;
  if(WIND.twd!=null&&WIND.tws!=null){
    const age=windAge();
    el.textContent=Math.round(WIND.twd)+'° @ '+WIND.tws.toFixed(1)+'kt · '+age;
    el.style.color='var(--green)';
  }else{
    el.textContent='No wind data — fetch via Wind button';
    el.style.color='var(--amber)';
  }
}

// ── WIND ZONES ────────────────────────────────────────────────────
function addWindZone(){
  prepEdited();
  PLAN.zones.push({distUpwindNm:0.5,halfWidthNm:0.3,twd:WIND.twd||215,tws:WIND.tws||12});
  renderPlanZones();
}
function removeWindZone(i){prepEdited();PLAN.zones.splice(i,1);renderPlanZones();}
function renderPlanZones(){
  const el=G('planZoneList');el.innerHTML='';
  PLAN.zones.forEach((z,i)=>{
    const d=document.createElement('div');d.className='zone-row';
    d.innerHTML=`<div class="zone-row-hdr"><span class="zone-lbl">ZONE ${i+1}</span><button class="zone-del" onclick="removeWindZone(${i})">&#x2715;</button></div>
    <div class="fg2">
      <div class="frow"><label>Upwind dist nm</label><input type="number" step="0.1" min="0" max="5" value="${z.distUpwindNm}" onchange="PLAN.zones[${i}].distUpwindNm=parseFloat(this.value)||0"></div>
      <div class="frow"><label>Half-width nm</label><input type="number" step="0.1" min="0.1" max="2" value="${z.halfWidthNm}" onchange="PLAN.zones[${i}].halfWidthNm=parseFloat(this.value)||0.3"></div>
    </div>
    <div class="fg2">
      <div class="frow"><label>TWD °</label><input type="number" step="1" min="0" max="359" value="${z.twd}" onchange="PLAN.zones[${i}].twd=parseFloat(this.value)||0"></div>
      <div class="frow"><label>TWS kt</label><input type="number" step="0.5" min="0" max="50" value="${z.tws}" onchange="PLAN.zones[${i}].tws=parseFloat(this.value)||10"></div>
    </div>`;
    el.appendChild(d);
  });
}

// ── GET PLAN WIND AT POSITION ──────────────────────────────────────
// Returns {twd, tws} for a given lat/lon under the current plan wind model
function planWindAt(lat, lon, timeSec){
  switch(PLAN.windMode){
    case 'fetch':
      return {twd: WIND.twd??215, tws: WIND.tws??12};
    case 'fixed': {
      const twd=trustInputNumber('pTWD',215);
      const tws=trustInputNumber('pTWS',12);
      return {twd, tws};
    }
    case 'osc': {
      const mean=trustInputNumber('pOscMean',215);
      const amp=trustInputNumber('pOscAmp',8);
      const period=trustInputNumber('pOscPeriod',8)*60;
      const tws=trustInputNumber('pOscTWS',12);
      let phase0=0;
      if(PLAN.oscPhase==='lift') phase0=-Math.PI/2;
      else if(PLAN.oscPhase==='head') phase0=Math.PI/2;
      const twd=normA(mean + amp*Math.sin(2*Math.PI*(timeSec||0)/period + phase0));
      return {twd, tws};
    }
    case 'zones': {
      if(!PLAN.zones.length) return {twd: WIND.twd??215, tws: WIND.tws??12};
      // Find start midpoint as reference
      const ref = CRS.pinA && CRS.pinB ? midLL(CRS.pinA,CRS.pinB) : {lat:lat,lon:lon};
      const upwindBrng = WIND.twd??215; // upwind direction
      const distNm = haversine(ref.lat,ref.lon,lat,lon)/1852;
      const bearingToPos = brng(ref.lat,ref.lon,lat,lon);
      const relAngle = angDiff(upwindBrng, bearingToPos) * Math.PI/180;
      const upwindDist = distNm * Math.cos(relAngle);
      const crossDist = Math.abs(distNm * Math.sin(relAngle));
      // Blend zones by proximity
      let totalW=0, blendTwd=0, blendTws=0;
      PLAN.zones.forEach(z=>{
        const dUp=Math.abs(upwindDist - z.distUpwindNm);
        const dCross=Math.max(0, crossDist - z.halfWidthNm);
        const dist=Math.sqrt(dUp*dUp + dCross*dCross);
        const w=Math.max(0, 1 - dist/0.5); // 0.5nm blend radius
        if(w>0){
          totalW+=w;
          // Circular mean for direction
          blendTwd += z.twd*w;
          blendTws += z.tws*w;
        }
      });
      if(totalW<0.01) return {twd: WIND.twd??215, tws: WIND.tws??12};
      return {twd: normA(blendTwd/totalW), tws: blendTws/totalW};
    }
    default:
      return {twd: WIND.twd??215, tws: WIND.tws??12};
  }
}

// ── PLAN POLAR WITH LEEWAY + CURRENT ─────────────────────────────
// Returns effective COG and SOG given heading, local wind, current
function planEffectiveCOG_SOG(hdg, twd, tws, currSet, currDrift, leeway){
  const bsp = pBSP(Math.abs(angDiff(twd, hdg)), tws);
  // Apply leeway: sideslip away from wind
  const twa = angDiff(twd, hdg);
  const leewayDir = twa < 0 ? 1 : -1; // positive twa = port tack, leeway to leeward (+)
  const cogHdg = normA(hdg + leewayDir * leeway);
  // Vector: boat velocity + current
  const bspMs = bsp * 0.514444;
  const vx = bspMs*Math.sin(cogHdg*Math.PI/180) + currDrift*0.514444*Math.sin(currSet*Math.PI/180);
  const vy = bspMs*Math.cos(cogHdg*Math.PI/180) + currDrift*0.514444*Math.cos(currSet*Math.PI/180);
  const sogMs = Math.sqrt(vx*vx+vy*vy);
  const cog = (Math.atan2(vx,vy)*180/Math.PI+360)%360;
  return {cog, sogMs, bsp};
}

// VMG toward a bearing accounting for leeway + current
function planVMG(hdg, twd, tws, markBrng, currSet, currDrift, leeway){
  const {cog, sogMs} = planEffectiveCOG_SOG(hdg, twd, tws, currSet, currDrift, leeway);
  const diff = angDiff(markBrng, cog) * Math.PI/180;
  return sogMs * Math.cos(diff); // m/s toward mark
}

// Optimal tack heading given wind + current + leeway
// Enforces no-sail zone (TWA < 32°) consistently with pBSP.
function planOptHdg(twd, tws, markBrng, currSet, currDrift, leeway, isUpwind){
  let bestVmg=-Infinity, bestHdg=twd;
  const twaMin = isUpwind ? 32 : 92;
  const twaMax = isUpwind ? 88 : 148;
  // Check both tack sides
  for(const sign of [-1,+1]){
    for(let twa=twaMin; twa<=twaMax; twa+=1){
      const h = normA(twd + sign*twa);
      const vmg = planVMG(h, twd, tws, markBrng, currSet, currDrift, leeway);
      if(vmg>bestVmg){bestVmg=vmg;bestHdg=h;}
    }
  }
  return {hdg:bestHdg, vmg:bestVmg};
}

// ── OSCILLATING WIND: EXPECTED-VALUE ROUTING ─────────────────────
// For oscillating wind, compute N scenario paths and pick expected minimum ETA.
// Capped at 3 half-cycles for mobile performance.
function planOscScenarios(){
  const mean=parseFloat(G('pOscMean').value)||215;
  const amp=parseFloat(G('pOscAmp').value)||8;
  const period=(parseFloat(G('pOscPeriod').value)||8)*60;
  const tws=parseFloat(G('pOscTWS').value)||12;
  // Sample at 0, 1/4, 1/2, 3/4 of a cycle plus mean
  const phases=[0, Math.PI/4, Math.PI/2, 3*Math.PI/4, Math.PI, -Math.PI/4, -Math.PI/2];
  let phase0=0;
  if(PLAN.oscPhase==='lift') phase0=-Math.PI/2;
  else if(PLAN.oscPhase==='head') phase0=Math.PI/2;
  return phases.map(dp=>{
    const twd=normA(mean + amp*Math.sin(phase0+dp));
    return {twd, tws, weight: dp===0 ? 2 : 1};
  });
}

// ── PLAN A SINGLE LEG ─────────────────────────────────────────────
function planLeg(fromLat, fromLon, toLat, toLon, wind, currSet, currDrift, leeway, tackSec, gybeSec){
  const {twd, tws} = wind;
  const mb = brng(fromLat,fromLon,toLat,toLon);
  const legType = classifyLeg_twd(mb, twd);
  const distM = haversine(fromLat,fromLon,toLat,toLon);
  const distNm = distM/1852;

  // ── REACH: sail direct heading, no maneuvers ──────────────────
  if(legType==='reach'){
    const {sogMs, bsp} = planEffectiveCOG_SOG(mb, twd, tws, currSet, currDrift, leeway);
    const vmgMs = sogMs; // on a reach, COG ≈ course to mark
    const eta = vmgMs>0.01 ? distM/vmgMs : 9999;
    const bspFinal = bsp>0 ? bsp : pBSP(Math.abs(angDiff(twd,mb)),tws);
    return {legType, distNm, optHdg:mb, bsp:bspFinal,
            vmgKt:vmgMs/0.514444, maneuvers:0, etaSec:eta,
            tacks:0, gybes:0,
            path:[{lat:fromLat,lon:fromLon,type:'start'},{lat:toLat,lon:toLon,type:'mark'}], wind};
  }

  const isUpwind = legType==='upwind';
  const manType = isUpwind ? 'tack' : 'gybe';
  const manSec  = isUpwind ? tackSec : gybeSec;

  // ── FIND OPTIMAL TACK ANGLES ──────────────────────────────────
  // Scan all headings. For upwind: TWA 32–88°. For downwind: TWA 92–148°.
  // Pick the heading that maximises VMG toward the mark bearing (mb).
  // Do this for BOTH tack sides independently.
  function bestHdgOnSide(twaSign){
    // twaSign: -1 = starboard tack (wind on stbd), +1 = port tack
    let best={vmg:-Infinity, hdg:twd, bsp:0, cog:twd, sogMs:0};
    const twaMin = isUpwind ? 32 : 92;
    const twaMax = isUpwind ? 88 : 148;
    for(let twa=twaMin; twa<=twaMax; twa+=1){
      const hdg = normA(twd + twaSign*twa);
      const eff = planEffectiveCOG_SOG(hdg, twd, tws, currSet, currDrift, leeway);
      if(eff.sogMs<0.01) continue;
      const diff = angDiff(mb, eff.cog)*Math.PI/180;
      const vmg = eff.sogMs*Math.cos(diff);
      if(vmg>best.vmg) best={vmg, hdg, bsp:eff.bsp, cog:eff.cog, sogMs:eff.sogMs};
    }
    return best;
  }

  const stbdTack = bestHdgOnSide(-1); // TWA negative = stbd tack (wind from stbd)
  const portTack = bestHdgOnSide(+1); // TWA positive = port tack

  // ── SOLVE TACK INTERSECTION IN NM SPACE ──────────────────────
  // Geometry: start at origin O=(0,0) in NM space.
  //   Leg A: sail COG_a direction from O until tack point T
  //   Leg B: sail COG_b direction from T until mark M
  //   Solve: O + t*Va = M - s*Vb  →  t*Va + s*Vb = M
  //   where Va = unit vector along COG_a, Vb = unit vector along COG_b
  //   (note: Vb is added as positive from T toward M)
  const markNM = refLLToXYnm(toLat, toLon, fromLat, fromLon);

  function solveIntersectionNM(cogA_deg, cogB_deg){
    const vA = refVec(cogA_deg);
    const vB = refVec(cogB_deg);
    // t*vA - s*(-vB) = markNM
    // t*vA.x + s*vB.x = markNM.x
    // t*vA.y + s*vB.y = markNM.y
    // Standard 2x2: [vA.x vB.x; vA.y vB.y] * [t;s] = [mx;my]
    // Wait — we want T = O + t*vA and M = T + s*vB
    // So: t*vA + s*vB = M - O = markNM
    const det = vA.x*vB.y - vB.x*vA.y;
    if(Math.abs(det)<1e-9) return null;
    const t = (markNM.x*vB.y - vB.x*markNM.y)/det;
    const s = (vA.x*markNM.y - markNM.x*vA.y)/det;
    if(t<=0||s<=0) return null; // tack point behind start or mark
    return {t, s}; // distances in NM
  }

  const candidates = [];

  // Try: stbd first then port (start on stbd tack)
  const sol1 = stbdTack.sogMs>0.01 && portTack.sogMs>0.01
    ? solveIntersectionNM(stbdTack.cog, portTack.cog) : null;
  if(sol1 && sol1.t>0.03 && sol1.s>0.03){
    const tp = refXYnmToLL(refVec(stbdTack.cog).x*sol1.t, refVec(stbdTack.cog).y*sol1.t, fromLat, fromLon);
    const eta = sol1.t*1852/stbdTack.sogMs + sol1.s*1852/portTack.sogMs + manSec;
    candidates.push({
      legType, distNm,
      optHdg: stbdTack.hdg, bsp: stbdTack.bsp,
      vmgKt: stbdTack.vmg/0.514444,
      maneuvers:1, etaSec:eta,
      tacks:isUpwind?1:0, gybes:isUpwind?0:1,
      startSide:'stbd',
      path:[
        {lat:fromLat,lon:fromLon,type:'start'},
        {lat:tp.lat,lon:tp.lon,type:manType,side:'stbd'},
        {lat:toLat,lon:toLon,type:'mark'}
      ],
      wind
    });
  }

  // Try: port first then stbd (start on port tack)
  const sol2 = portTack.sogMs>0.01 && stbdTack.sogMs>0.01
    ? solveIntersectionNM(portTack.cog, stbdTack.cog) : null;
  if(sol2 && sol2.t>0.03 && sol2.s>0.03){
    const tp = refXYnmToLL(refVec(portTack.cog).x*sol2.t, refVec(portTack.cog).y*sol2.t, fromLat, fromLon);
    const eta = sol2.t*1852/portTack.sogMs + sol2.s*1852/stbdTack.sogMs + manSec;
    candidates.push({
      legType, distNm,
      optHdg: portTack.hdg, bsp: portTack.bsp,
      vmgKt: portTack.vmg/0.514444,
      maneuvers:1, etaSec:eta,
      tacks:isUpwind?1:0, gybes:isUpwind?0:1,
      startSide:'port',
      path:[
        {lat:fromLat,lon:fromLon,type:'start'},
        {lat:tp.lat,lon:tp.lon,type:manType,side:'port'},
        {lat:toLat,lon:toLon,type:'mark'}
      ],
      wind
    });
  }

  // ── PICK BEST CANDIDATE or FALLBACK ──────────────────────────
  if(candidates.length){
    return candidates.sort((a,b)=>a.etaSec-b.etaSec)[0];
  }

  // Fallback: use the better of the two single tacks VMG-toward-mark
  // (handles edge cases: very short legs, mark nearly abeam, etc.)
  const better = stbdTack.vmg >= portTack.vmg ? stbdTack : portTack;
  const betterSide = stbdTack.vmg >= portTack.vmg ? 'stbd' : 'port';
  const eta = better.sogMs>0.01 ? distM/better.sogMs : 9999;
  return {
    legType, distNm,
    optHdg: better.hdg, bsp: better.bsp,
    vmgKt: better.vmg/0.514444,
    maneuvers:0, etaSec:eta,
    tacks:0, gybes:0,
    path:[{lat:fromLat,lon:fromLon,type:'start'},{lat:toLat,lon:toLon,type:'mark'}],
    wind
  };
}

// Classify leg by explicit twd instead of global WIND.twd
function classifyLeg_twd(mb, twd){
  const a=Math.abs(angDiff(twd,mb));
  if(a<70)return'upwind';if(a>110)return'downwind';return'reach';
}

// refSolveIntersection adapted to lat/lon with COG
function refSolveIntersection_latlon(fromLat,fromLon,cog1,toLat,toLon,cog2){
  const nm = refLLToXYnm(toLat,toLon,fromLat,fromLon);
  const v1 = refVec(cog1), v2 = refVec(cog2);
  const det = v1.x*v2.y - v2.x*v1.y;
  if(Math.abs(det)<1e-9) return null;
  const u=(nm.x*v2.y - v2.x*nm.y)/det;
  const v=(v1.x*nm.y - nm.x*v1.y)/det;
  if(u<=0||v<=0) return null;
  const tp = refXYnmToLL(v1.x*u, v1.y*u, fromLat, fromLon);
  return {lat:tp.lat, lon:tp.lon, d1:u, d2:v};
}

// ── FULL COURSE PLAN ──────────────────────────────────────────────
function planFullCourse(currSet, currDrift, leeway, tackSec, gybeSec, overrideStart, overrideFinish){
  const targets = courseTargets(overrideFinish);
  if(!targets.length) return null;

  // PLAN can route from mid-line, either pin, GPS, or a custom testing start.
  const pStart = overrideStart || planStartPoint();
  let fromLat = pStart ? pStart.lat : null, fromLon = pStart ? pStart.lon : null;
  if(fromLat==null) return null;

  const legs = [];
  let totalEta = 0;
  let timeSoFar = 0;

  for(let i=0;i<targets.length;i++){
    const tgt = targets[i];
    const midLat=(fromLat+tgt.lat)/2, midLon=(fromLon+tgt.lon)/2;

    let wind;
    if(PLAN.windMode==='osc'){
      // Expected-value: average over scenarios
      const scenarios = planOscScenarios();
      const totalW = scenarios.reduce((s,sc)=>s+sc.weight,0);
      const legResults = scenarios.map(sc=>({
        r: planLeg(fromLat,fromLon,tgt.lat,tgt.lon,sc,currSet,currDrift,leeway,tackSec,gybeSec),
        w: sc.weight
      }));
      // Pick scenario closest to expected ETA
      const avgEta = legResults.reduce((s,{r,w})=>s+r.etaSec*w,0)/totalW;
      const best = legResults.reduce((best,{r,w})=>Math.abs(r.etaSec-avgEta)<Math.abs(best.r.etaSec-avgEta)?{r,w}:best, legResults[0]);
      wind = {twd: best.r.wind.twd, tws: best.r.wind.tws};
      const legR = best.r;
      legR.isOscExpected = true;
      legR.oscAvgEta = avgEta;
      legR.wind = wind;
      legs.push({...legR, label: tgt.label||String(i+1), target:tgt});
      totalEta += avgEta;
      timeSoFar += avgEta;
    } else {
      wind = planWindAt(midLat, midLon, timeSoFar);
      const legR = planLeg(fromLat,fromLon,tgt.lat,tgt.lon,wind,currSet,currDrift,leeway,tackSec,gybeSec);
      legs.push({...legR, label: tgt.label||String(i+1), target:tgt});
      totalEta += legR.etaSec;
      timeSoFar += legR.etaSec;
    }

    fromLat=tgt.lat; fromLon=tgt.lon;
  }

  return {legs, totalEta};
}

// ── START LINE BIAS (PLAN VERSION) ───────────────────────────────
function planStartBias(twd){
  if(!CRS.pinA||!CRS.pinB) return null;
  const B = ll2xy(CRS.pinA, CRS.pinB);
  const lineLen = Math.sqrt(B.x*B.x+B.y*B.y);
  if(lineLen<2) return null;
  const up={x:Math.sin(twd*Math.PI/180), y:Math.cos(twd*Math.PI/180)};
  const mid={x:B.x/2, y:B.y/2};
  const aP=-mid.x*up.x-mid.y*up.y;
  const bP=(B.x-mid.x)*up.x+(B.y-mid.y)*up.y;
  const fav = aP>=bP ? 'A' : 'B';
  const biasM = Math.abs(aP-bP);
  return {fav:biasM<1?'EVEN':fav,biasM,lineLen};
}

// ── BUILD NARRATIVE ───────────────────────────────────────────────
function buildNarrative(planResult, bias, twd){
  if(!planResult||!planResult.legs.length) return 'No course data.';
  const legs = planResult.legs;
  let lines = [];

  if(PLAN.result&&PLAN.result.optStart){lines.push(renderStartOptSummary(PLAN.result.optStart));}
  if(PLAN.result&&PLAN.result.optFinish){lines.push(renderFinishOptSummary(PLAN.result.optFinish));}

  if(bias){
    const origin=planResult.legs[0].path[0];
    lines.push('<b>Planned start</b> · '+origin.label+' · '+Math.round(twd)+'°T wind. Line bias excludes current and traffic.');
  }

  legs.forEach((leg,i)=>{
    const legNum = i+1;
    // startSide is set by the new planLeg: 'stbd' or 'port'
    const startSide = leg.startSide || (angDiff(leg.wind.twd, leg.optHdg)<0 ? 'stbd' : 'port');
    const startSideName = startSide==='stbd' ? 'starboard' : 'port';
    const manStr = leg.maneuvers===0 ? 'no maneuvers — lay direct' :
                   leg.tacks===1 ? 'one tack' :
                   leg.gybes===1 ? 'one gybe' :
                   leg.maneuvers+' maneuvers';
    const hdgStr = leg.optHdg+'°T · track '+Math.round(leg.track)%360+'°T';
    let line = '<b>Leg '+legNum+' → '+leg.label+':</b> ';
    if(leg.legType==='upwind'){
      line += 'Beat '+leg.distNm.toFixed(2)+'nm. Lead on <b>'+startSideName+' tack</b> ('+hdgStr+'), '+manStr+'.';
      if(leg.maneuvers>0){
        const otherSide = startSide==='stbd'?'port':'starboard';
        const returnHdg = leg.returnHdg;
        line += ' Return on '+otherSide+' tack ('+returnHdg+'°).';
      }
      line += ' VMG '+leg.vmgKt.toFixed(1)+'kt.';
    } else if(leg.legType==='downwind'){
      line += 'Run '+leg.distNm.toFixed(2)+'nm. Lead on <b>'+startSideName+' gybe</b> ('+hdgStr+'), '+manStr+'.';
      line += ' VMG '+leg.vmgKt.toFixed(1)+'kt.';
    } else {
      line += 'Reach '+leg.distNm.toFixed(2)+'nm. Steer <b>'+hdgStr+'</b> direct. '+leg.bsp.toFixed(1)+'kt BSP.';
    }
    if(leg.isOscExpected) line += ' <span style="color:var(--amber)">[osc avg]</span>';
    if(leg.gybes)line+=' After gybe '+leg.returnHdg+'°T.';
    if(leg.target?.rounding && leg.target.rounding!=='none')
      line+=' Leave the mark to '+(leg.target.rounding==='port'?'port':'starboard')+'.';
    lines.push(line);
  });

  const totalMin = Math.round(planResult.totalEta/60);
  const totalStr = (Math.floor(totalMin/60)?Math.floor(totalMin/60)+'h ':'')+(totalMin%60)+'m';
  lines.push('<b>Estimated elapsed:</b> '+totalStr);
  return lines.join('<br>');
}

// ── BUILD SVG DIAGRAM ─────────────────────────────────────────────
function buildCourseSVG(planResult, twd){
  if(!planResult||!planResult.legs.length) return '<svg viewBox="0 0 200 200"></svg>';

  // Gather all points
  const allPts = [];
  if(CRS.pinA) allPts.push(CRS.pinA);
  if(CRS.pinB) allPts.push(CRS.pinB);
  const planSt = planResult.legs[0].path[0];
  if(planSt) allPts.push(planSt);
  planResult.legs.forEach(leg=>{
    leg.path.forEach(pt=>allPts.push(pt));
  });

  if(allPts.length<2) return '<svg viewBox="0 0 200 200"></svg>';

  let minLat=Infinity,maxLat=-Infinity,minLon=Infinity,maxLon=-Infinity;
  allPts.forEach(p=>{
    if(p.lat!=null){minLat=Math.min(minLat,p.lat);maxLat=Math.max(maxLat,p.lat);}
    if(p.lon!=null){minLon=Math.min(minLon,p.lon);maxLon=Math.max(maxLon,p.lon);}
  });

  const pad=0.0012;
  const spanLat=Math.max(maxLat-minLat,0.004)+pad*2;
  const spanLon=Math.max(maxLon-minLon,0.004)+pad*2;
  const cosLat=Math.max(.05,Math.cos((maxLat+minLat)*Math.PI/360));
  const W=240,H=Math.max(144,Math.min(320,Math.round(W*spanLat/(spanLon*cosLat))));
  const scale=Math.min((W-24)/(spanLon*cosLat),(H-24)/spanLat);
  function toSVG(lat,lon){
    return {x:W/2+(lon-(minLon+maxLon)/2)*cosLat*scale,
            y:H/2-(lat-(minLat+maxLat)/2)*scale};
  }

  let svgParts = [];
  svgParts.push(`<svg viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg" style="background:#050d18;border-radius:6px">`);

  // Wind arrow (top right)
  const windRad = (twd - 90) * Math.PI/180;
  const wax=W-20, way=20;
  const wex=wax+Math.cos(windRad)*16, wey=way+Math.sin(windRad)*16;
  svgParts.push(`<line x1="${wax}" y1="${way}" x2="${wex}" y2="${wey}" stroke="#f5a623" stroke-width="2"/>`);
  svgParts.push(`<text x="${wax}" y="${way-5}" font-family="monospace" font-size="8" fill="#f5a623" text-anchor="middle">${Math.round(twd)}°</text>`);

  // Course route
  planResult.legs.forEach((leg,li)=>{
    const pts = leg.path.filter(p=>p.lat!=null);
    if(pts.length<2) return;
    const col = leg.legType==='upwind'?'#3ddc84':leg.legType==='downwind'?'#4a9eff':'#f5a623';
    const selected = PLAN.selectedLeg===li;
    const dimmed = PLAN.selectedLeg!=null && !selected;
    const opacity = dimmed ? 0.20 : 1;
    const sw = selected ? 4 : 2;
    let d='';
    pts.forEach((p,i)=>{
      const {x,y}=toSVG(p.lat,p.lon);
      d+=i===0?`M${x.toFixed(1)},${y.toFixed(1)}`:`L${x.toFixed(1)},${y.toFixed(1)}`;
    });
    svgParts.push(`<path d="${d}" stroke="${col}" stroke-width="${sw}" fill="none" stroke-dasharray="6,3" opacity="${opacity}" style="cursor:pointer" onclick="setPlanReviewLeg(${li})"/>`);
    // Leg number chip near midpoint
    const mid=pts[Math.floor((pts.length-1)/2)];
    if(mid){const m=toSVG(mid.lat,mid.lon);svgParts.push(`<circle cx="${m.x.toFixed(1)}" cy="${m.y.toFixed(1)}" r="${selected?7:5}" fill="#03080f" stroke="${col}" stroke-width="${selected?2:1}" opacity="${dimmed?0.35:1}" onclick="setPlanReviewLeg(${li})" style="cursor:pointer"/>`);svgParts.push(`<text x="${m.x.toFixed(1)}" y="${(m.y+3).toFixed(1)}" font-family="monospace" font-size="7" fill="${col}" text-anchor="middle" opacity="${dimmed?0.35:1}" onclick="setPlanReviewLeg(${li})" style="cursor:pointer">${li+1}</text>`);}
    // Maneuver markers
    pts.filter(p=>p.type==='tack'||p.type==='gybe').forEach(p=>{
      const {x,y}=toSVG(p.lat,p.lon);
      const lbl=p.type==='tack'?'T':'G';
      svgParts.push(`<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="6" fill="${col}" stroke="#03080f" stroke-width="1" opacity="${opacity}"/>`);
      svgParts.push(`<text x="${x.toFixed(1)}" y="${(y+3).toFixed(1)}" font-family="monospace" font-size="7" fill="#000" text-anchor="middle" opacity="${opacity}">${lbl}</text>`);
    });
  });

  // Start line
  if(CRS.pinA&&CRS.pinB){
    const a=toSVG(CRS.pinA.lat,CRS.pinA.lon),b=toSVG(CRS.pinB.lat,CRS.pinB.lon);
    svgParts.push(`<line x1="${a.x.toFixed(1)}" y1="${a.y.toFixed(1)}" x2="${b.x.toFixed(1)}" y2="${b.y.toFixed(1)}" stroke="#f5a623" stroke-width="2.5"/>`);
    svgParts.push(`<circle cx="${a.x.toFixed(1)}" cy="${a.y.toFixed(1)}" r="5" fill="#f5a623"/><text x="${a.x.toFixed(1)}" y="${(a.y+2).toFixed(1)}" font-family="monospace" font-size="6" fill="#000" text-anchor="middle">A</text>`);
    svgParts.push(`<circle cx="${b.x.toFixed(1)}" cy="${b.y.toFixed(1)}" r="5" fill="#f5a623"/><text x="${b.x.toFixed(1)}" y="${(b.y+2).toFixed(1)}" font-family="monospace" font-size="6" fill="#000" text-anchor="middle">B</text>`);
  }

  // Finish gate
  const fg=finishGateEnds();
  if(fg){
    const fa=toSVG(fg.a.lat,fg.a.lon),fb=toSVG(fg.b.lat,fg.b.lon);
    svgParts.push(`<line x1="${fa.x.toFixed(1)}" y1="${fa.y.toFixed(1)}" x2="${fb.x.toFixed(1)}" y2="${fb.y.toFixed(1)}" stroke="#4a9eff" stroke-width="2" stroke-dasharray="4,3"/>`);
    if(PLAN.optFinish&&PLAN.optFinish.lat!=null){
      const of=toSVG(PLAN.optFinish.lat,PLAN.optFinish.lon);
      svgParts.push(`<circle cx="${of.x.toFixed(1)}" cy="${of.y.toFixed(1)}" r="7" fill="#4a9eff" stroke="#03080f" stroke-width="1.5"/>`);
      svgParts.push(`<text x="${of.x.toFixed(1)}" y="${(of.y+3).toFixed(1)}" font-family="monospace" font-size="7" fill="#03080f" text-anchor="middle">F</text>`);
      svgParts.push(`<text x="${of.x.toFixed(1)}" y="${(of.y-10).toFixed(1)}" font-family="monospace" font-size="7" fill="#4a9eff" text-anchor="middle">OPT FIN</text>`);
    }
  }

  // Plan start position marker
  const pst = planSt;
  if(pst&&pst.lat!=null){
    const ps=toSVG(pst.lat,pst.lon);
    svgParts.push(`<circle cx="${ps.x.toFixed(1)}" cy="${ps.y.toFixed(1)}" r="7" fill="#cce0f0" stroke="#03080f" stroke-width="1.5"/>`);
    svgParts.push(`<text x="${ps.x.toFixed(1)}" y="${(ps.y+3).toFixed(1)}" font-family="monospace" font-size="7" fill="#03080f" text-anchor="middle">S</text>`);
    svgParts.push(`<text x="${ps.x.toFixed(1)}" y="${(ps.y-10).toFixed(1)}" font-family="monospace" font-size="7" fill="#cce0f0" text-anchor="middle">START</text>`);
  }

  // Marks
  planResult.legs.forEach(leg=>{
    const last=leg.path[leg.path.length-1];
    if(!last||last.lat==null) return;
    const {x,y}=toSVG(last.lat,last.lon);
    const lbl=leg.label||'M';
    svgParts.push(`<polygon points="${x},${y-8} ${x+7},${y+4} ${x-7},${y+4}" fill="#00d4aa" stroke="#03080f" stroke-width="1"/>`);
    svgParts.push(`<text x="${x.toFixed(1)}" y="${(y+16).toFixed(1)}" font-family="monospace" font-size="8" fill="#00d4aa" text-anchor="middle">${lbl}</text>`);
  });

  // Laylines for upwind marks (from mark toward start zone)
  planResult.legs.filter(l=>l.legType==='upwind').forEach(leg=>{
    const mk=leg.path[leg.path.length-1];if(!mk||!mk.lat)return;
    const {x,y}=toSVG(mk.lat,mk.lon);
    const twa=parseFloat(G('pTWD')?G('pTWD').value:'')||(leg.wind.twd)||215;
    const optA=35; // approximate layline angle
    const layLen=50;
    const sR=(twa+180+optA)*Math.PI/180;
    const pR=(twa+180-optA)*Math.PI/180;
    svgParts.push(`<line x1="${x.toFixed(1)}" y1="${y.toFixed(1)}" x2="${(x+Math.sin(sR)*layLen).toFixed(1)}" y2="${(y-Math.cos(sR)*layLen).toFixed(1)}" stroke="rgba(61,220,132,0.3)" stroke-width="1" stroke-dasharray="3,3"/>`);
    svgParts.push(`<line x1="${x.toFixed(1)}" y1="${y.toFixed(1)}" x2="${(x+Math.sin(pR)*layLen).toFixed(1)}" y2="${(y-Math.cos(pR)*layLen).toFixed(1)}" stroke="rgba(232,64,64,0.3)" stroke-width="1" stroke-dasharray="3,3"/>`);
  });

  svgParts.push('</svg>');
  return svgParts.join('');
}


// ── START LINE OPTIMIZER ──────────────────────────────────────────
function linePointAt(frac){
  if(!CRS.pinA||!CRS.pinB)return null;
  const f=Math.max(0,Math.min(1,frac));
  return {
    lat: CRS.pinA.lat + (CRS.pinB.lat-CRS.pinA.lat)*f,
    lon: CRS.pinA.lon + (CRS.pinB.lon-CRS.pinA.lon)*f,
    frac:f,
    label:'Line '+Math.round(f*100)+'% A→B'
  };
}
function projectedLinePointFor(lat,lon){
  if(!CRS.pinA||!CRS.pinB||lat==null||lon==null)return null;
  const B=ll2xy(CRS.pinA,CRS.pinB);
  const P=ll2xy(CRS.pinA,{lat,lon});
  const len2=B.x*B.x+B.y*B.y;
  if(len2<1)return linePointAt(0.5);
  const raw=(P.x*B.x+P.y*B.y)/len2;
  const f=Math.max(0,Math.min(1,raw));
  const pt=linePointAt(f);
  if(pt){pt.rawFrac=raw;pt.label='Projected line '+Math.round(f*100)+'% A→B';}
  return pt;
}
function raceStartLineOrigin(){
  return startTargetPoint();
}
function optimizePlanStart(currSet,currDrift,leeway,tackSec,gybeSec){
  if(!CRS.pinA||!CRS.pinB)return null;
  let segs=Math.round(Number(G('pStartSegs')&&G('pStartSegs').value)||21);
  if(segs<5)segs=5;if(segs>61)segs=61;if(segs%2===0)segs+=1;
  const avoid=Math.max(0,Math.min(0.4,(Number(G('pStartAvoid')&&G('pStartAvoid').value)||0)/100));
  const candidates=[];
  for(let i=0;i<segs;i++){
    const f=segs===1?0.5:i/(segs-1);
    if(f<avoid||f>1-avoid)continue;
    const pt=linePointAt(f);
    if(!pt)continue;
    const res=planFullCourse(currSet,currDrift,leeway,tackSec,gybeSec,pt);
    if(!res||!Number.isFinite(res.totalEta))continue;
    candidates.push({pt,result:res,totalEta:res.totalEta,frac:f});
  }
  if(!candidates.length)return null;
  candidates.sort((a,b)=>a.totalEta-b.totalEta);
  const best=candidates[0];
  best.deltaMid=0;
  const mid=candidates.find(c=>Math.abs(c.frac-0.5)<(1/(segs-1)/2+1e-6));
  if(mid)best.deltaMid=mid.totalEta-best.totalEta;
  best.top=candidates.slice(0,5).map((c,idx)=>({rank:idx+1,frac:c.frac,totalEta:c.totalEta,delta:c.totalEta-best.totalEta,pt:c.pt}));
  return best;
}
function renderStartOptSummary(opt){
  if(!opt)return '';
  const side=opt.frac<0.5?'toward Pin A':opt.frac>0.5?'toward Pin B':'midline';
  const gain=opt.deltaMid>1?' · '+Math.round(opt.deltaMid)+'s vs mid':'';
  const top=opt.top.map(c=>Math.round(c.frac*100)+'% +' + Math.round(c.delta)+'s').join(' / ');
  return '<b>Optimal start:</b> '+Math.round(opt.frac*100)+'% A→B ('+side+'). Course '+fmtDur(opt.totalEta)+gain+'. <b>Top:</b> '+top+'.';
}

// ── FINISH LINE OPTIMIZER ────────────────────────────────────────
function optimizePlanFinish(currSet,currDrift,leeway,tackSec,gybeSec,startPt){
  const gate=finishGateEnds();
  if(!gate||!CRS.wpts.length)return null;
  let segs=Math.round(Number(G('pStartSegs')&&G('pStartSegs').value)||21);
  if(segs<5)segs=5;if(segs>61)segs=61;if(segs%2===0)segs+=1;
  const avoid=Math.max(0,Math.min(0.4,(Number(G('pStartAvoid')&&G('pStartAvoid').value)||0)/100));
  const candidates=[];
  for(let i=0;i<segs;i++){
    const f=segs===1?0.5:i/(segs-1);
    if(f<avoid||f>1-avoid)continue;
    const fin=finishLinePointAt(f);
    if(!fin)continue;
    const res=planFullCourse(currSet,currDrift,leeway,tackSec,gybeSec,startPt||null,fin);
    if(!res||!Number.isFinite(res.totalEta))continue;
    candidates.push({pt:fin,result:res,totalEta:res.totalEta,frac:f});
  }
  if(!candidates.length)return null;
  candidates.sort((a,b)=>a.totalEta-b.totalEta);
  const best=candidates[0];
  const mid=candidates.find(c=>Math.abs(c.frac-0.5)<(1/(segs-1)/2+1e-6));
  best.deltaMid=mid?mid.totalEta-best.totalEta:0;
  best.top=candidates.slice(0,5).map((c,idx)=>({rank:idx+1,frac:c.frac,totalEta:c.totalEta,delta:c.totalEta-best.totalEta,pt:c.pt}));
  return best;
}
function renderFinishOptSummary(opt){
  if(!opt)return '';
  const side=opt.frac<0.5?'toward Finish A':opt.frac>0.5?'toward Finish B':'midline';
  const gain=opt.deltaMid>1?' · '+Math.round(opt.deltaMid)+'s vs mid':'';
  const top=opt.top.map(c=>Math.round(c.frac*100)+'% +' + Math.round(c.delta)+'s').join(' / ');
  return '<b>Optimal finish:</b> '+Math.round(opt.frac*100)+'% A→B ('+side+'). Course '+fmtDur(opt.totalEta)+gain+'. <b>Top:</b> '+top+'.';
}

// ── MAIN ANALYZE ENTRY POINT ──────────────────────────────────────
function runPlanAnalysis(){
  const btn=G('planBtn');
  const msgEl=G('planMsg');
  const warns=[];

  // Gather inputs
  const currSet=parseFloat(G('pCurrSet').value);
  const currDrift=parseFloat(G('pCurrDrift').value)||0;
  const leeway=trustCoreSettings().leewayDegrees;
  const tackSec=parseFloat(G('pTackSec').value)||20;
  const gybeSec=parseFloat(G('pGybeSec').value)||12;

  if(isNaN(currSet)||currDrift===0){
    if(currDrift>0) warns.push('Current set not entered — using 0°');
  }

  // Validate course
  if(!CRS.wpts.length){
    showPlanMsg('Add an RC mark first: Course → RC Marks → Tap Map → Add Marks', 'err');
    return;
  }
  const targets=courseTargets();
  if(!targets.length){
    showPlanMsg('No course targets — set marks in Course modal', 'err');
    return;
  }

  // Validate wind
  if(PLAN.windMode==='fetch'&&(WIND.twd==null||!WIND.tws||isWindStale()||WIND.src?.startsWith('PLAN-'))){
    showPlanMsg('No wind data — fetch wind first', 'err');
    return;
  }

  // Position note
  const pStart=planStartPoint();
  if(PLAN.startMode==='gps'&&!liveFix())return showPlanMsg('GPS start needs a current fix','err');
  if(!pStart)return showPlanMsg('Set a start line or select a start position','err');
  if(pStart) warns.push('Plan start position: '+pStart.label);
  else warns.push('No plan start available — set start line, GPS, or custom start');

  if(currDrift===0) warns.push('No current entered — assumed zero');

  btn.classList.add('running');
  btn.textContent='COMPUTING…';
  msgEl.textContent='';

  // Defer to allow UI update
  setTimeout(()=>{
    try{
      invalidateBrief();
      const windForBias = planWindAt(pStart.lat,pStart.lon,0);
      const bias = planStartBias(windForBias.twd);
      let optStart=null;
      if(PLAN.startMode==='optimized'){
        optStart=optimizePlanStart(isNaN(currSet)?0:currSet,currDrift,leeway,tackSec,gybeSec);
        if(optStart){
          PLAN.optStart={...optStart.pt,label:'Optimized '+Math.round(optStart.frac*100)+'% A→B'};
          warns.unshift('Start optimizer selected '+Math.round(optStart.frac*100)+'% A→B · '+fmtDur(optStart.totalEta)+(optStart.deltaMid>1?' · '+Math.round(optStart.deltaMid)+'s faster than mid':'')+'.');
          saveState();
        } else {
          warns.unshift('Start optimizer unavailable — set both start pins first.');
        }
      }
      // Finish line optimizer: choose the fastest legal crossing point on the finish gate.
      const startForPlan = (PLAN.startMode==='optimized' && PLAN.optStart && PLAN.optStart.lat!=null)
        ? {lat:PLAN.optStart.lat,lon:PLAN.optStart.lon,label:PLAN.optStart.label||'Optimized start'}
        : planStartPoint();
      const optFinish = optimizePlanFinish(isNaN(currSet)?0:currSet,currDrift,leeway,tackSec,gybeSec,startForPlan);
      if(optFinish){
        PLAN.optFinish={...optFinish.pt,label:'Optimized FIN '+Math.round(optFinish.frac*100)+'% A→B'};
        warns.unshift('Finish optimizer selected '+Math.round(optFinish.frac*100)+'% A→B · '+fmtDur(optFinish.totalEta)+(optFinish.deltaMid>1?' · '+Math.round(optFinish.deltaMid)+'s faster than mid':'')+'.');
        saveState();
      }

      const result = planFullCourse(
        isNaN(currSet)?0:currSet,
        currDrift, leeway, tackSec, gybeSec,
        null,
        PLAN.optFinish||null
      );

      if(!result){
        showPlanMsg('Could not compute route — check course setup', 'err');
        btn.classList.remove('running');
        btn.textContent='▶ ANALYZE RACE';
        return;
      }

      const origin={...result.legs[0].path[0]};
      PLAN.result={result,bias,windForBias,origin,optStart,optFinish,windMode:PLAN.windMode,windModel:trustCorePlanWindModel()};
      PLAN.selectedLeg=null;
      if(!RACE.started)CRS.activeMark=0;
      computeActiveRaceSolution('plan-unified',false,true);
      dirty=true;
      saveState();

      // Render results
      renderPlanResult(result, bias, windForBias.twd, warns);

    } catch(e){
      console.error('[PLAN]',e);
      showPlanMsg('Analysis error — see console', 'err');
    }
    btn.classList.remove('running');
    btn.textContent='▶ ANALYZE RACE';
  }, 30);
}

function showPlanMsg(msg, type){
  const el=G('planMsg');
  el.textContent=msg;
  el.style.color=type==='err'?'var(--red)':'var(--amber)';
}


function legReviewLabel(leg,i){
  const name=leg.label||('Leg '+(i+1));
  const type=leg.legType==='upwind'?'Beat':leg.legType==='downwind'?'Run':'Reach';
  return 'Leg '+(i+1)+' → '+name+' · '+type;
}
function legReviewManeuver(leg){
  if(!leg)return '—';
  if(leg.maneuvers===0)return 'no maneuvers';
  if(leg.tacks)return leg.tacks+' tack'+(leg.tacks>1?'s':'');
  if(leg.gybes)return leg.gybes+' gybe'+(leg.gybes>1?'s':'');
  return leg.maneuvers+' maneuvers';
}
function setPlanReviewLeg(i){
  if(!PLAN.result||!PLAN.result.result)return;
  const n=PLAN.result.result.legs.length;
  if(i==null||i<0||i>=n)PLAN.selectedLeg=null;
  else PLAN.selectedLeg=(PLAN.selectedLeg===i?null:i);
  updatePlanLegReview();
}
function updatePlanLegReview(){
  if(!PLAN.result||!PLAN.result.result)return;
  const result=PLAN.result.result;
  const twd=(PLAN.result.windForBias&&PLAN.result.windForBias.twd)||WIND.twd||parseFloat(G('pTWD')&&G('pTWD').value)||0;
  // table row state
  [...document.querySelectorAll('#bLegBody tr')].forEach((tr,idx)=>{
    tr.classList.toggle('sel',PLAN.selectedLeg===idx);
    tr.classList.toggle('dim',PLAN.selectedLeg!=null&&PLAN.selectedLeg!==idx);
  });
  // review card
  const card=G('legReviewCard'),main=G('legReviewMain'),sub=G('legReviewSub');
  if(card&&main&&sub){
    if(PLAN.selectedLeg==null){
      card.classList.remove('vis');
    }else{
      const leg=result.legs[PLAN.selectedLeg];
      card.classList.add('vis');
      const side=leg.tack==='port'?'PORT':leg.tack==='stbd'?'STBD':(leg.legType==='reach'?'REACH':'ROUTE');
      main.textContent=legReviewLabel(leg,PLAN.selectedLeg)+' · '+leg.optHdg+'°';
      sub.innerHTML='<b>'+side+'</b> · '+leg.distNm.toFixed(2)+'nm · BSP '+leg.bsp.toFixed(1)+'kt · VMG '+leg.vmgKt.toFixed(1)+'kt · '+legReviewManeuver(leg)+' · '+fmtDur(leg.etaSec);
    }
  }
  // redraw diagram with selected leg opacity
  const ps=G('planSvg'); if(ps)ps.innerHTML=buildCourseSVG(result,twd);
}

function renderPlanResult(result, bias, twd, warns){
  // Favored end
  if(bias){
    G('bFavEnd').textContent=bias.fav;
    G('bFavBias').textContent=bias.fav==='EVEN'?'Even line':Math.round(bias.biasM)+' m farther upwind';
    G('bFavTack').textContent='Selected start · '+result.legs[0].path[0].label;
  } else {
    G('bFavEnd').textContent='--';
    G('bFavBias').textContent='No start line';
    G('bFavTack').textContent='Set pins in Course';
  }

  // Narrative
  G('bNarrative').innerHTML = buildNarrative(result, bias, twd);

  // Leg table
  const tbody=G('bLegBody');tbody.innerHTML='';
  if(PLAN.selectedLeg!=null && PLAN.selectedLeg>=result.legs.length) PLAN.selectedLeg=null;
  result.legs.forEach((leg,idx)=>{
    const tr=document.createElement('tr');
    tr.className='leg-review-row'+(PLAN.selectedLeg===idx?' sel':(PLAN.selectedLeg!=null?' dim':''));
    tr.dataset.legIndex=idx;
    tr.onclick=()=>setPlanReviewLeg(idx);
    const visitLabel=(leg.label||'')+(result.legs.filter(l=>l.label===leg.label).length>1?' #'+(result.legs.slice(0,idx+1).filter(l=>l.label===leg.label).length):'');
    const typeLabel=leg.legType==='upwind'?'↑ UP':leg.legType==='downwind'?'↓ DN':'→ RCH';
    const manLabel=leg.maneuvers===0?'—':(leg.tacks?leg.tacks+'T':leg.gybes+'G');
    tr.innerHTML=`<td>${visitLabel}</td><td>${typeLabel}</td><td>${leg.distNm.toFixed(2)}</td><td>${leg.optHdg}°</td><td>${leg.bsp.toFixed(1)}</td><td>${leg.vmgKt.toFixed(1)}</td><td>${manLabel}</td><td>${fmtDur(leg.etaSec)}</td>`;
    tbody.appendChild(tr);
  });
  G('bTotTime').textContent=fmtDur(result.totalEta);

  // SVG
  G('planSvg').innerHTML=buildCourseSVG(result, twd);
  updatePlanLegReview();

  // Warnings
  const wDiv=G('planWarnings');wDiv.innerHTML='';
  warns.forEach(w=>{
    const d=document.createElement('div');d.className='plan-warn';d.textContent='⚠ '+w;
    wDiv.appendChild(d);
  });

  G('planResult').classList.add('vis');
}

// ── SHARE BRIEF ───────────────────────────────────────────────────
function sharePlanBrief(){
  if(!PLAN.result){toast('Run analysis first');return;}
  const {result, bias, windForBias} = PLAN.result;
  const twd=windForBias.twd, tws=windForBias.tws;
  let txt='RACE BRIEF\n';
  txt+='Wind: '+Math.round(twd)+'° @ '+tws.toFixed(1)+'kt\n';
  if(bias) txt+='Start '+PLAN.result.origin.label+' · Wind bias '+bias.fav+' '+Math.round(bias.biasM)+' m\n';
  result.legs.forEach(leg=>{
    txt+=`Leg→${leg.label}: ${leg.legType.toUpperCase()} ${leg.distNm.toFixed(2)}nm  HDG ${leg.optHdg}°  VMG ${leg.vmgKt.toFixed(1)}kt  ${leg.maneuvers}M  ${fmtDur(leg.etaSec)}\n`;
  });
  txt+='Total: '+fmtDur(result.totalEta)+'\n';
  txt+='— TACTICIAN v08.50';
  if(navigator.share){
    navigator.share({title:'Race Brief',text:txt}).catch(()=>{});
  } else if(navigator.clipboard){
    navigator.clipboard.writeText(txt).then(()=>toast('Brief copied')).catch(()=>toast('Copy failed'));
  } else {
    toast('Share not supported — try long-press');
  }
}

// ── PLAN MODE TOOLBAR: add Plan button ────────────────────────────
// (Already handled in HTML toolbar patch)




// ══════════════════════════════════════════════════════════════════
// ACTIVE RACE SOLUTION CORE — v08.43
// One remaining-course solution feeds Plan/Start/Race displays.
// The renderer still runs every frame; the optimizer is called by events.
// ══════════════════════════════════════════════════════════════════
let ACTIVE_RACE_SOLUTION = null;
let ACTIVE_SOLUTION_SEQ = 0;
let ACTIVE_SOLUTION_LAST_KEY = '';
let ACTIVE_SOLUTION_LAST_HARD_KEY = '';
const REPLAN_CFG={
  minAutoMs:10000,           // minimum interval between automatic replans
  stationarySog:0.5,          // below this, GPS drift never drives replan
  windImmediateDeg:15,
  windSustainedDeg:10,
  windSustainedMs:12000,
  twsImmediateKt:3,
  xteMeters:40,
  xteLegFrac:0.10,
  gpsMoveMeters:75
};
const REPLAN_STATE={lastAt:0,lastReason:'none',lastTwd:null,lastTws:null,windShiftStart:null,lastOrigin:null,lastXte:null};

function activeSolutionTargets(){return courseTargets();}
function activeSolutionOrigin(preferPlanStart=false){
  const gunGone = RACE.started || (raceIsStarted&&raceIsStarted());
  const preGunFirstLeg = CRS.activeMark===0 && (previewPlan()||CRS.pinA&&CRS.pinB) && !gunGone;
  if(preGunFirstLeg){
    const p = (typeof raceStartLineOrigin==='function') ? raceStartLineOrigin() : (typeof planStartPoint==='function'?planStartPoint():null);
    if(p) return {...p,mode:'prestart-line'};
  }
  if(preferPlanStart&&!gunGone){
    const ps = (typeof planStartPoint==='function') ? planStartPoint() : null;
    if(ps) return {...ps,mode:'plan-start'};
  }
  if(gunGone&&!liveFix())return null;
  if(NAV.lat!=null&&NAV.lon!=null) return {lat:NAV.lat,lon:NAV.lon,label:'GPS',mode:'gps'};
  const ps = (typeof planStartPoint==='function') ? planStartPoint() : null;
  if(ps) return {...ps,mode:'plan-start-fallback'};
  return null;
}
function solutionHardKeyFor(targets){
  // Hard key excludes live GPS drift. It changes only when the actual race problem changes.
  const t = (targets||[]).map(x=>(x.label||x.kind||'T')+':'+x.lat.toFixed(5)+','+x.lon.toFixed(5)).join('|');
  const fin = PLAN&&PLAN.optFinish?((PLAN.optFinish.frac||0).toFixed(3)):'nofin';
  const currSet=Number(G('pCurrSet')&&G('pCurrSet').value)||0;
  const currDrift=Number(G('pCurrDrift')&&G('pCurrDrift').value)||0;
  return [t,CRS.activeMark,fin,Math.round(currSet),Math.round(currDrift*10)].join('::');
}
function solutionKeyFor(origin, targets){
  // Soft key is informational only. Coarse origin rounding prevents stationary GPS drift from spawning new solution IDs.
  const w = WIND.twd==null?'nw':Math.round(WIND.twd)+'/'+Math.round((WIND.tws||0)*10);
  const o = origin?origin.mode+':'+origin.lat.toFixed(4)+','+origin.lon.toFixed(4):'no-origin';
  return [o,solutionHardKeyFor(targets),w].join('::');
}
function shouldReplanActiveSolution(origin,targets,reason,force){
  const now=Date.now();
  const hardKey=solutionHardKeyFor(targets);
  const old=ACTIVE_RACE_SOLUTION;
  if(force)return {yes:true,reason:reason||'force'};
  if(!old||old.origin?.mode!==origin.mode)return {yes:true,reason:reason||'initial'};
  if(hardKey!==ACTIVE_SOLUTION_LAST_HARD_KEY)return {yes:true,reason:'course_or_mark_changed'};
  if(reason && reason!=='refresh')return {yes:true,reason};

  const moving=(NAV.sog||0)>=REPLAN_CFG.stationarySog;
  const twd=WIND.twd, tws=WIND.tws;
  const lastTwd=old.windSnapshot&&old.windSnapshot.twd;
  const lastTws=old.windSnapshot&&old.windSnapshot.tws;
  const dTwd=(twd!=null&&lastTwd!=null)?Math.abs(angDiff(lastTwd,twd)):0;
  const dTws=(tws!=null&&lastTws!=null)?Math.abs((tws||0)-(lastTws||0)):0;

  if(dTwd>=REPLAN_CFG.windImmediateDeg)return {yes:true,reason:'wind_shift_immediate_'+Math.round(dTwd)+'deg'};
  if(dTws>=REPLAN_CFG.twsImmediateKt)return {yes:true,reason:'wind_speed_change_'+dTws.toFixed(1)+'kt'};
  if(dTwd>=REPLAN_CFG.windSustainedDeg){
    if(!REPLAN_STATE.windShiftStart)REPLAN_STATE.windShiftStart=now;
    if(now-REPLAN_STATE.windShiftStart>=REPLAN_CFG.windSustainedMs)return {yes:true,reason:'wind_shift_sustained_'+Math.round(dTwd)+'deg'};
  }else{
    REPLAN_STATE.windShiftStart=null;
  }

  // If stationary, ignore GPS drift and keep the existing solution. Heartbeat telemetry still records state.
  if(!moving)return {yes:false,reason:'stationary_no_replan'};

  if(now-(old.generatedAt||0)<REPLAN_CFG.minAutoMs)return {yes:false,reason:'min_interval'};

  const moved=(old.origin&&origin)?haversine(old.origin.lat,old.origin.lon,origin.lat,origin.lon):0;
  if(moved>=REPLAN_CFG.gpsMoveMeters)return {yes:true,reason:'boat_moved_'+Math.round(moved)+'m'};
  const xte=(typeof computeXTE==='function')?Math.abs(computeXTE()||0):0;
  const legDist=old.path&&old.path.length>1?haversine(old.path[0].lat,old.path[0].lon,old.path[old.path.length-1].lat,old.path[old.path.length-1].lon):0;
  const xteLimit=Math.max(REPLAN_CFG.xteMeters,legDist*REPLAN_CFG.xteLegFrac);
  if(xte>=xteLimit)return {yes:true,reason:'xte_'+Math.round(xte)+'m'};

  return {yes:false,reason:'no_threshold'};
}

function computeActiveRaceSolution(reason='manual', preferPlanStart=false, force=false){
  return safeRun('computeActiveRaceSolution',()=>{
    if(COURSE_EDIT)return ACTIVE_RACE_SOLUTION;
    const origin = activeSolutionOrigin(preferPlanStart);
    const targets = activeSolutionTargets();
    const brief=previewPlan();
    if(!origin||!targets.length||RACE.finishedAt||(!brief&&(WIND.twd==null||!WIND.tws||WIND.src?.startsWith('PLAN-')))){
      ACTIVE_RACE_SOLUTION=null; optPath=[]; return null;
    }
    const hardKey = solutionHardKeyFor(targets);
    if(brief&&!force&&ACTIVE_RACE_SOLUTION?.coursePortfolio===brief.result.coursePortfolio)return ACTIVE_RACE_SOLUTION;
    const gate = shouldReplanActiveSolution(origin,targets,reason,force);
    if(!gate.yes && ACTIVE_RACE_SOLUTION){
      ACTIVE_RACE_SOLUTION.lastReplanDecision=gate.reason;
      optPath=ACTIVE_RACE_SOLUTION.path||[];
      return ACTIVE_RACE_SOLUTION;
    }
    ACTIVE_SOLUTION_LAST_KEY=solutionKeyFor(origin,targets);
    ACTIVE_SOLUTION_LAST_HARD_KEY=hardKey;

    // Holistic remaining-course solve from the current origin. This intentionally
    // uses the same full-course portfolio layer that Race draws, so the first
    // steering command is selected because it optimizes the remaining course,
    // not just the next waypoint.
    // Prior to the gun the brief is the route. Do not re-solve a similar
    // problem from a new projection or a different observation.
    const cp = brief?brief.result.coursePortfolio:computeCoursePortfolio(origin.lat,origin.lon);
    const rec = cp && cp.recommended;
    if(!rec?.path||rec.path.length<2){
      // A next-mark-only fallback could violate the following rounding.
      ACTIVE_RACE_SOLUTION=null;optPath=[];coursePortfolio=null;return null;
    }
    optPath=rec.path.slice();
    optPath.meta={...rec.path.meta};
    coursePortfolio=cp;
    routePortfolio=cp.firstPF;
    if(!optPath.meta) optPath.meta={};
    const id=++ACTIVE_SOLUTION_SEQ;
    optPath.meta.solutionId=id;
    optPath.meta.solutionReason=reason;
    optPath.meta.originMode=origin.mode;
    optPath.meta.remainingTargets=targets.length;
    optPath.meta.generatedAt=Date.now();

    const b=optPath[1];
    const hdg=b.helm;
    const leg=optPath.meta.leg;
    const side=b.boardSide;
    ACTIVE_RACE_SOLUTION={
      id, reason, origin, targets, path:optPath,
      generatedAt:Date.now(), coursePortfolio, routePortfolio,
      windSnapshot:brief?{...brief.windForBias}:{twd:WIND.twd,tws:WIND.tws},
      replan:true,replanReason:reason||'manual',lastReplanDecision:'created',
      firstCommand:{hdg,side,leg,vmg:Number.isFinite(optPath.meta.avgVmg)?optPath.meta.avgVmg:null},
      totalEtaSec:(coursePortfolio&&coursePortfolio.recommended&&coursePortfolio.recommended.totalEtaSec)||optPath.meta.courseEta||optPath.meta.eta||null,
      trust:currentRecommendationTrust()
    };
    return ACTIVE_RACE_SOLUTION;
  },null);
}

// Override the legacy race refresh so Race mode always uses the holistic
// remaining-course solution. Before the gun it starts from the optimized legal
// line point; after the gun it starts from live GPS.
refreshOptPath = function(){
  return safeRun('refreshOptPath.activeCore',()=>{
    if(COURSE_EDIT)return optPath;
    const tgt=activeMark();
    if(!tgt){optPath=[];ACTIVE_RACE_SOLUTION=null;return optPath;}
    const sol=computeActiveRaceSolution('refresh',false,false);
    return sol&&sol.path?sol.path:[];
  },[]);
};

// Override route instruction to read from ACTIVE_RACE_SOLUTION when available.
routeFirstInstruction = function(){
  if((!ACTIVE_RACE_SOLUTION || ACTIVE_RACE_SOLUTION.path!==optPath) && optPath&&optPath.length>=2){
    // keep legacy paths readable if a temporary fallback produced optPath
  }
  if(!optPath||optPath.length<2)return null;
  const a=optPath[0],b=optPath[1],z=optPath[optPath.length-1];
  const hdg=b.helm;
  const meta=optPath.meta||{};
  const whole=brng(a.lat,a.lon,z.lat,z.lon);
  const leg=meta.leg||classifyLeg(whole);
  const side=b.boardSide;
  const action=b.type==='tack'?'TO TACK':b.type==='gybe'?'TO GYBE':'DIRECT';
  const vmg=Number.isFinite(meta.avgVmg)?meta.avgVmg:null;
  return{hdg,side,leg,action,vmg,meta,solution:ACTIVE_RACE_SOLUTION};
};

// Publish Plan results into the same active-solution object after analysis.
const _runPlanAnalysis_v0843 = runPlanAnalysis;
runPlanAnalysis = function(){
  return _runPlanAnalysis_v0843.apply(this,arguments);
};

// Show solution identity in Race chip so divergence is obvious. Dev-only.
const _updateRaceUI_v0843 = updateRaceUI;
updateRaceUI = function(){
  _updateRaceUI_v0843.apply(this,arguments);
  if(VIEW.dev && appMode==='race' && ACTIVE_RACE_SOLUTION){
    const lc=G('legChip');
    if(lc && lc.style.display!=='none' && !lc.textContent.includes('SOL ')){
      lc.textContent += ' · SOL '+ACTIVE_RACE_SOLUTION.id+' · '+ACTIVE_RACE_SOLUTION.origin.mode.toUpperCase();
    }
  }
};



// ══════════════════════════════════════════════════════════════════
// v08.44 — TELEMETRY V2 + COURSE DIRECTIONS PANEL
// Model-run rows are intentionally hidden from Race mode. The compact panel
// now shows helm-readable course directions while telemetry exports carry
// enough context to analyze performance offline.
// ══════════════════════════════════════════════════════════════════
function fmtNm(m){return isFinite(m)?(m/1852).toFixed(m<370?'2':'1')+'nm':'--';}
function sideFromHdg(hdg){
  if(WIND.twd==null||hdg==null)return 'reach';
  const a=Math.abs(angDiff(WIND.twd,hdg));
  if(a>70&&a<110)return 'reach';
  return tackFromCourse(hdg);
}
function buildCourseDirections(maxRows=3){
  const path=(ACTIVE_RACE_SOLUTION&&ACTIVE_RACE_SOLUTION.path&&ACTIVE_RACE_SOLUTION.path.length>1)?ACTIVE_RACE_SOLUTION.path:optPath;
  if(!path||path.length<2)return [];
  const rows=[];
  for(let i=0;i<path.length-1&&rows.length<maxRows;i++){
    const a=path[i],b=path[i+1];
    const d=haversine(a.lat,a.lon,b.lat,b.lon);
    if(d<5)continue;
    const hdg=b.helm??brng(a.lat,a.lon,b.lat,b.lon);
    const side=b.boardSide??sideFromHdg(hdg);
    let label='LEG '+(i+1);
    if(i===0)label='NOW';
    else if(b.type==='finish'||b.kind==='finish')label='FIN';
    else if(b.type==='mark')label='MARK';
    else if(b.type==='tack'||b.type==='gybe')label=(b.type||'TURN').toUpperCase();
    const action=side==='reach'?'REACH':(side==='stbd'?'STBD':'PORT');
    rows.push({label,hdg,side,action,dist:d,to:b.label||b.kind||b.type||''});
  }
  return rows;
}
function updateDirectionsPanel(){
  const panel=G('modelPanel'),list=G('dirList'),now=G('dirNow'),sum=G('dirSummary');
  if(!panel||!list||!now||!sum)return;
  const rows=buildCourseDirections(3);
  if(!rows.length){panel.classList.remove('vis');return;}
  const first=rows[0];
  now.textContent=first.hdg+'°';
  now.style.color=first.side==='stbd'?'var(--green)':first.side==='port'?'var(--red)':'var(--blue)';
  const sol=ACTIVE_RACE_SOLUTION;
  sum.textContent=(first.action+' · '+fmtNm(first.dist))+(sol?' · SOL '+sol.id:'');
  list.innerHTML='';
  rows.forEach((r,i)=>{
    const div=document.createElement('div');
    div.className='dir-row'+(i===0?' active':'');
    div.innerHTML=`<div>${r.label}</div><div>${r.hdg}°</div><div class="side ${r.side}">${r.action}</div><div class="dir-note">for ${fmtNm(r.dist)}${r.to?' → '+r.to:''}</div>`;
    list.appendChild(div);
  });
  panel.classList.add('vis');
}
updateModelPanel = updateDirectionsPanel;

// Telemetry helpers for offline race analysis.
function telemetrySchemaV3(){
  return {
    required:['iso','log_mode','mode','sample_reason','gps_valid','moving','lat','lon','gps_accuracy_m','sog','cog','hdg','twd','tws','wind_age_s','twa_actual','target_cts','target_twa','polar_bsp_target','polar_bsp_actual','perf_pct_target','perf_pct_actual','active_solution_id','roll','pitch','peak_g'],
    note:'DEV logs stationary heartbeat at 1 Hz. RACE logs events plus heartbeat. Performance fields are analysis-only until confidence gates are validated.'
  };
}
function telemetrySchemaV2(){return telemetrySchemaV3();}



// ══════════════════════════════════════════════════════════════════
// v08.45 — UNIFIED PLAN/RACE ROUTING CORE
// Plan mode now consumes the same course portfolio / active solution core as
// Race mode. The old planLeg math remains in the file for rollback/reference,
// but planFullCourse is overridden here so Plan and Race share the same solver.
// ══════════════════════════════════════════════════════════════════
function planResultFromCoursePortfolio(cp){
  if(!cp||!cp.recommended||!Array.isArray(cp.recommended.legs))return null;
  const legs=[];
  let total=0;
  cp.recommended.legs.forEach((cl,i)=>{
    const sc=cl.score; if(!sc||!sc.path||sc.path.length<2)return;
    const path=sc.path;
    const a=path[0], b=path[1], z=path[path.length-1];
    const optHdg=b.helm;
    const whole=brng(a.lat,a.lon,z.lat,z.lon);
    const mode=(sc.mode || (path.meta&&path.meta.mode) || (path.meta&&path.meta.leg) || classifyLeg(whole));
    let legType='reach';
    if(mode==='fetch'||mode==='tack'||mode==='upwind') legType='upwind';
    else if(mode==='run'||mode==='gybe'||mode==='downwind') legType='downwind';
    else legType='reach';
    const tws=sc.wind&&Number.isFinite(sc.wind.speed)?sc.wind.speed:(WIND.tws??10);
    const twd=sc.wind&&Number.isFinite(sc.wind.direction)?sc.wind.direction:(WIND.twd??215);
    const bsp=pBSP ? pBSP(Math.abs(angDiff(twd,optHdg)),tws) : 0;
    const eta=Number(sc.etaSec)||0;
    total+=eta;
    legs.push({
      label: cl.label || (z.label||z.kind||String(i+1)),
      target:z,
      path,
      legType,
      distNm: Number(sc.distNm)||haversine(a.lat,a.lon,z.lat,z.lon)/1852,
      optHdg,
      bsp: Number.isFinite(bsp)?bsp:0,
      vmgKt: Number(sc.avgVmg)||0,
      maneuvers: Number(sc.maneuverCount)||0,
      tacks: Number(sc.tackCount)||0,
      gybes: Number(sc.gybeCount)||0,
      etaSec: eta,
      wind:{twd,tws},
      startSide:b.boardSide,track:b.track,returnHdg:z.helm,
      source:'ACTIVE_CORE'
    });
  });
  return {legs,totalEta:cp.recommended.totalEtaSec||total,source:'ACTIVE_RACE_SOLUTION_CORE',coursePortfolio:cp};
}
function unifiedPlanFullCourse(currSet, currDrift, leeway, tackSec, gybeSec, overrideStart, overrideFinish){
  const start=overrideStart || planStartPoint();
  if(!start||start.lat==null||start.lon==null)return null;
  const targets=[];
  CRS.wpts.forEach((mark,i)=>targets.push({...mark,kind:'mark',idx:i}));
  const finish=finishTarget(overrideFinish);
  if(finish&&targets.length)targets.push(finish);
  if(!targets.length)return null;
  const windModel=trustCorePlanWindModel();
  const cp=trustCoreCoursePortfolio({
    origin:start,targets,windModel,
    currentSetDegrees:Number(currSet)||0,
    currentDriftKnots:Number(currDrift)||0,
    leewayDegrees:Number(leeway)||0,
    tackPenaltySeconds:Number(tackSec)||20,
    gybePenaltySeconds:Number(gybeSec)||12
  });
  return planResultFromCoursePortfolio(cp);
}
planFullCourse = unifiedPlanFullCourse;

// ── TRUST CORE ADAPTER ────────────────────────────────────────────
// The UI remains legacy DOM, but all active recommendations now come from one
// pure, replayable core. The older planners above are retained only as inert
// rollback/reference code; these late bindings are authoritative.
function trustInputNumber(id,fallback){
  const el=G(id),raw=el&&String(el.value).trim();
  const value=raw===''?NaN:Number(raw);
  return Number.isFinite(value)?value:fallback;
}
function trustCoreSettings(){
  return {
    currentSetDegrees:trustInputNumber('pCurrSet',0),
    currentDriftKnots:Math.max(0,trustInputNumber('pCurrDrift',0)),
    leewayDegrees:Math.max(0,trustInputNumber('pLeeway',3)),
    tackPenaltySeconds:Math.max(0,trustInputNumber('pTackSec',20)),
    gybePenaltySeconds:Math.max(0,trustInputNumber('pGybeSec',12))
  };
}
function currentRecommendationTrust(){
  if(appMode==='race'&&previewPlan())return {level:'estimated',commandState:'ESTIMATE',reasons:[]};
  const now=Date.now();
  const gpsAt=NAV.gpsAt;
  const headingAt=NAV.headingAt||(WIND.src==='Demo'?now:null);
  const windAtMs=WIND.src?.startsWith('PLAN-')?null:WIND.observedAt||WIND.fetchedAt;
  const result=TacticianCore.recommendationConfidence({
    gpsAccuracyMeters:gpsAt?NAV.gpsAcc:null,
    gpsAgeSeconds:gpsAt?(now-gpsAt)/1000:NaN,
    windAgeSeconds:windAtMs?(now-windAtMs)/1000:NaN,
    headingAgeSeconds:headingAt?(now-headingAt)/1000:NaN,
    windSource:WIND.src==='Manual'?'manual':'remote',
    polarSource:'estimated'
  });
  return {...result,commandState:result.level==='good'?'COMMAND':result.level==='estimated'?'ESTIMATE':'NO RELIABLE SOLUTION'};
}
function trustCoreLiveWindModel(){
  return TacticianCore.fixedWindModel({direction:WIND.twd,speed:WIND.tws,source:WIND.src||'live'});
}
function trustCoreRaceWindModel(){
  const gunGone=RACE.started||(typeof raceIsStarted==='function'&&raceIsStarted());
  return !gunGone&&PLAN.result?trustCorePlanWindModel():trustCoreLiveWindModel();
}
function trustCorePlanWindModel(){
  const mode=PLAN.windMode||'fixed';
  return TacticianCore.legacyWindToCore({
    mode,
    live:{direction:WIND.twd,speed:WIND.tws,source:WIND.src||'fetched'},
    fixed:{direction:trustInputNumber('pTWD',215),speed:trustInputNumber('pTWS',12)},
    oscillating:{
      meanDirection:trustInputNumber('pOscMean',215),
      speed:trustInputNumber('pOscTWS',12),
      amplitudeDegrees:trustInputNumber('pOscAmp',8),
      periodSeconds:trustInputNumber('pOscPeriod',8)*60,
      phase:PLAN.oscPhase||'mid'
    },
    zones:PLAN.zones,
    pinA:CRS.pinA,pinB:CRS.pinB
  });
}
function trustCoreMode(candidate){
  if(candidate.type==='tack'||candidate.type==='gybe')return candidate.type;
  const wind=candidate.wind||{direction:WIND.twd};
  const twa=Math.abs(angDiff(wind.direction,candidate.firstHeading));
  return twa<70?'fetch':twa>110?'run':'reach';
}
function trustCoreScore(candidate){
  if(!candidate||!candidate.path||candidate.path.length<2)return null;
  const mode=trustCoreMode(candidate);
  const tackCount=candidate.type==='tack'?1:0;
  const gybeCount=candidate.type==='gybe'?1:0;
  // Each endpoint carries the heading to sail TO it and predicted ground track.
  const path=candidate.path.map((point,i)=>{
    if(!i)return {...point};
    const helm=i===1?candidate.firstHeading:candidate.lastHeading;
    const track=i===1?candidate.firstCourse:candidate.lastCourse;
    const windFrom=candidate.wind?.direction??WIND.twd;
    const boardSide=TacticianCore.tackSide(helm,windFrom)||'reach';
    return {...point,helm:Math.round(helm*10)%3600/10,track,boardSide,windFrom};
  });
  const rh=haversine(path[0].lat,path[0].lon,path[path.length-1].lat,path[path.length-1].lon);
  const avgVmg=rh/(candidate.etaSeconds||1)/0.514444;
  const score={
    path,planner:'trust-core',label:candidate.label||mode.toUpperCase(),
    etaSec:candidate.etaSeconds,rawEtaSec:candidate.etaSeconds,
    distNm:candidate.distanceMeters/1852,tackCount,gybeCount,
    maneuverCount:candidate.maneuverCount||0,avgVmg,
    minBoardNm:(candidate.minBoardMeters||0)/1852,risk:0,confidence:0.9,mode,wind:candidate.wind||null
  };
  path.meta={
    planner:'trust-core',source:'trust-core',engineVersion:TacticianCore.ROUTING_ENGINE_VERSION,
    eta:score.etaSec,rawEta:score.etaSec,leg:mode,label:score.label,
    tacks:tackCount,gybes:gybeCount,avgVmg,confidence:score.confidence,mode,
    bearing:brng(path[0].lat,path[0].lon,path[path.length-1].lat,path[path.length-1].lon),
    alternatives:[],wind:candidate.wind||null
  };
  return score;
}
function trustCoreRoutePortfolio(fLat,fLon,toLat,toLon){
  if(WIND.twd==null||WIND.tws==null||!Object.keys(polarTable).length)return {recommended:null,alternatives:[],all:[],diag:{reason:'missing-input'}};
  const origin={lat:fLat,lon:fLon},target={lat:toLat,lon:toLon};
  const settings=trustCoreSettings();
  const leg=TacticianCore.solveLeg({
    origin,target,wind:{direction:WIND.twd,speed:WIND.tws,source:WIND.src||'live'},
    polar:TacticianCore.legacyPolarToCore(polarTable,POLAR_TWS),
    current:{setDegrees:settings.currentSetDegrees,driftKnots:settings.currentDriftKnots},
    options:settings
  });
  const all=(leg.candidates||[]).map(trustCoreScore).filter(Boolean);
  const recommended=all[0]||null;
  const alternatives=all.slice(0,8);
  if(recommended)recommended.path.meta.alternatives=alternatives.slice(1,5).map(x=>({label:x.label,planner:x.planner,etaSec:x.etaSec,maneuvers:x.maneuverCount,confidence:x.confidence}));
  return {recommended,alternatives,all,diag:{reason:leg.reason,engineVersion:leg.engineVersion,rawTotal:all.length}};
}
function trustCoreCoursePortfolio({origin,targets,windModel,currentSetDegrees,currentDriftKnots,leewayDegrees,tackPenaltySeconds,gybePenaltySeconds,beamWidth=24}){
  const result=TacticianCore.solveLegacyCourse({
    origin,targets,polarTable,windSpeeds:POLAR_TWS,windModel,
    currentSetDegrees,currentDriftKnots,leewayDegrees,tackPenaltySeconds,gybePenaltySeconds,
    beamWidth
  });
  const solution=result&&result.solution;
  if(!solution)return null;
  const legs=solution.legs.map((candidate,i)=>{
    const score=trustCoreScore(candidate);
    return {label:targets[i].label||String(i+1),score,path:score.path,planner:'trust-core'};
  });
  const fullPath=legs.flatMap((leg,i)=>leg.path.slice(i?1:0));
  const first=legs[0].score;
  fullPath.meta={...first.path.meta,planner:'trust-core',course:true,courseEta:solution.totalEtaSeconds,
    engineVersion:solution.engineVersion,inputSummary:solution.inputSummary,
    courseLegs:legs.map(leg=>({label:leg.label,etaSec:leg.score.etaSec,maneuvers:leg.score.maneuverCount,planner:'trust-core'}))};
  const rec={first,legs,path:fullPath,totalEtaSec:solution.totalEtaSeconds,maneuverCount:solution.maneuverCount,
    confidence:0.9,label:'TRUST CORE '+first.label,alternatives:solution.alternatives};
  const firstPF={recommended:first,alternatives:[first],all:[first],diag:{reason:result.reason,engineVersion:result.engineVersion}};
  return {recommended:rec,strategies:[rec],targets,firstPF,engineVersion:result.engineVersion};
}
computeRoutePortfolio = trustCoreRoutePortfolio;
computeCoursePortfolio = function(fLat,fLon){
  const targets=courseTargets();
  if(!targets.length)return null;
  const settings=trustCoreSettings();
  const cp=trustCoreCoursePortfolio({origin:{lat:fLat,lon:fLon},targets,windModel:trustCoreRaceWindModel(),...settings});
  if(cp){coursePortfolio=cp;routePortfolio=cp.firstPF;}
  return cp;
};

// Invalidate an edited scenario before any new recommendation can be shown.
function invalidateBrief(){
  PLAN.result=null;
  PLAN.optStart=null;
  PLAN.optFinish=null;
  PLAN.selectedLeg=null;
  G('planResult').classList.remove('vis');
  ACTIVE_RACE_SOLUTION=null;
  optPath=[];
  dirty=true;
}
function prepEdited(){
  if(PLAN.result)showPlanMsg('Settings changed · analyze again for an updated preview','warn');
  invalidateBrief();
  clearTimeout(prepEdited.timer);
  prepEdited.timer=setTimeout(()=>{refreshOptPath();saveState();},200);
}
G('modePlan').addEventListener('input',e=>{
  if(e.target.matches('input,select'))prepEdited();
});

// ── INIT ──────────────────────────────────────────────────
G('polarPreset').value='hobie18';loadPolarPreset();commitPolar(false);
loadState();
G('mapBtn').classList.toggle('on',VIEW.map);
G('mapBtn').textContent=VIEW.map?'MAP ON':'MAP';
if(G('devBtn')){G('devBtn').classList.toggle('on',VIEW.dev);G('devBtn').textContent=VIEW.dev?'DEV ON':'DEV';}
renderWsrcList();dirty=true;
requestAnimationFrame(rafLoop);
