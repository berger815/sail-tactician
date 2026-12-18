'use strict';

// Course Setup v2 race-day containment patch.
// app-1 owns the legacy state; this late-loaded classic script makes CRS the
// single draft source of truth while the Course modal is open. That guarantees
// the map that is rendered and the map used to decode a tap share one bounds
// calculation, and prevents stale/synthetic NAV state from dragging setup away.

function courseV2Num(id){
  const el=G(id),n=el?parseFloat(el.value):NaN;
  return Number.isFinite(n)?n:null;
}
function courseV2ValidLat(v){return v!=null&&v>=-90&&v<=90;}
function courseV2ValidLon(v){return v!=null&&v>=-180&&v<=180;}
function courseV2Pair(latId,lonId){
  const lat=courseV2Num(latId),lon=courseV2Num(lonId);
  return courseV2ValidLat(lat)&&courseV2ValidLon(lon)?{lat,lon}:null;
}
function syncCourseDraftFromForm(){
  if(!COURSE_EDIT)return;
  CRS.pinA=courseV2Pair('cALat','cALon');
  CRS.pinB=courseV2Pair('cBLat','cBLon');
  const tack=courseV2Num('cTackDur');
  if(tack!=null)CRS.tackDur=Math.max(5,Math.min(60,Math.round(tack)));
  if(G('finMode')&&G('finMode').value==='custom'){
    CRS.finA=courseV2Pair('cFALat','cFALon');
    CRS.finB=courseV2Pair('cFBLat','cFBLon');
  }else{
    CRS.finA=null;CRS.finB=null;
  }
  dirty=true;
}
function courseV2HasLiveGps(){
  return NAV.lat!=null&&NAV.lon!=null&&NAV.gpsAt!=null&&(Date.now()-NAV.gpsAt)<120000;
}
function courseV2HasMapAnchor(){
  return !!(CRS.pinA||CRS.pinB||CRS.wpts.length||CRS.finA||CRS.finB||courseV2HasLiveGps());
}

// Keep the current transactional snapshot, but immediately treat CRS as the
// editable draft. Inputs then update that draft in real time.
beginCourseEdit=function(){
  if(!COURSE_EDIT){
    const panel=G('sensorPanel');
    COURSE_EDIT={snapshot:cloneCourseState(),previousMode:appMode,sensorPanelWasOpen:!!(panel&&panel.style.display==='flex')};
    syncCourseFormFromState();
  }
};

// Map placement always consumes the latest typed/GPS values before leaving the
// modal. With no GPS or entered coordinate, refuse to invent a geography.
beginCourseMapSetup=function(target,returnTab){
  if(!COURSE_EDIT)beginCourseEdit();
  syncCourseDraftFromForm();
  if(!courseV2HasMapAnchor()){
    toast('Set one coordinate or turn on GPS before opening the map');
    return;
  }
  beginMapPlacement(target,'course',returnTab);
};

gpsToPin=function(w){
  if(!liveFix()){toast(sensorsOn?'Waiting for GPS fix…':'Tap Sensors first');return;}
  const id=w==='A'?['cALat','cALon']:['cBLat','cBLon'];
  G(id[0]).value=NAV.lat.toFixed(6);G(id[1]).value=NAV.lon.toFixed(6);
  syncCourseDraftFromForm();
  toast('GPS → Pin '+w);
};

// One bounds path for drawing AND tap inversion. During Course editing, stale
// persisted NAV is intentionally excluded; only a recent real GPS fix may join
// the draft course points. The old Little River production fallback is gone.
getBounds=function(){
  const pts=[];
  if(CRS.pinA)pts.push(CRS.pinA);if(CRS.pinB)pts.push(CRS.pinB);
  CRS.wpts.forEach(w=>pts.push(w));if(CRS.finA)pts.push(CRS.finA);if(CRS.finB)pts.push(CRS.finB);
  if(!COURSE_EDIT&&!mapPlacement)pts.push(...optPath);
  const pst=planStartPoint&&planStartPoint();if(pst)pts.push({lat:pst.lat,lon:pst.lon});
  const editingCourse=!!COURSE_EDIT||!!(mapPlacement&&mapPlacement.context==='course');
  if(NAV.lat!=null&&NAV.lon!=null&&(!editingCourse||courseV2HasLiveGps()))pts.push({lat:NAV.lat,lon:NAV.lon});
  if(!pts.length)return null;
  let s=Infinity,n=-Infinity,w=Infinity,e=-Infinity;
  pts.forEach(p=>{s=Math.min(s,p.lat);n=Math.max(n,p.lat);w=Math.min(w,p.lon);e=Math.max(e,p.lon);});
  const pLa=Math.max((n-s)*0.35,0.005),pLo=Math.max((e-w)*0.35,0.006);
  return{s:s-pLa,n:n+pLa,w:w-pLo,e:e+pLo};
};

// Commit the draft without manufacturing a boat position. NAV now means boat
// position only; planning/course preview no longer writes synthetic coordinates.
saveCourse=function(){
  return safeRun('saveCourse.v2',()=>{
    if(!COURSE_EDIT)beginCourseEdit();
    syncCourseDraftFromForm();
    if(!CRS.pinA||!CRS.pinB){toast('Need valid coordinates for both start pins');return;}
    if(G('finMode')&&G('finMode').value==='custom'&&(!CRS.finA||!CRS.finB)){
      toast('Need valid coordinates for both finish pins');return;
    }
    for(const [a,b] of [[CRS.pinA,CRS.pinB],[CRS.finA,CRS.finB]]){
      if(a&&b&&!usableLine(a,b)){toast('Place line ends at least 2 m apart');return;}
    }
    const original=COURSE_EDIT.snapshot;
    if(JSON.stringify(original)!==JSON.stringify(cloneCourseState()))invalidateBrief();
    if(CRS.wpts.length>0&&CRS.activeMark<0)CRS.activeMark=0;
    // A restored NAV coordinate has no gpsAt timestamp and is not a trustworthy
    // live boat position. Drop it instead of letting it pull the post-save map.
    if(!courseV2HasLiveGps()&&WIND.src!=='Demo'){NAV.lat=null;NAV.lon=null;NAV.pLat=null;NAV.pLon=null;NAV.pT=null;}
    const session=COURSE_EDIT;COURSE_EDIT=null;
    closeModal('mCourse');restoreCourseAuxPanel(session);
    toast('Course saved · updating route');dirty=true;saveState();scheduleCourseRecompute('course-v2');
  });
};

function installCourseV2Inputs(){
  const ids=['cALat','cALon','cBLat','cBLon','cFALat','cFALon','cFBLat','cFBLon','cTackDur'];
  ids.forEach(id=>{const el=G(id);if(el)el.addEventListener('input',syncCourseDraftFromForm);});
  const fm=G('finMode');if(fm)fm.addEventListener('change',()=>{toggleFinCustom();syncCourseDraftFromForm();});
}

document.addEventListener('DOMContentLoaded',function(){
  try{
    installCourseV2Inputs();
    const d=document.getElementById('recRaceDate');
    if(d && !d.value){
      const now=new Date();
      const local=new Date(now.getTime()-now.getTimezoneOffset()*60000);
      d.value=local.toISOString().slice(0,10);
    }
    const t=document.getElementById('recWarningTime');
    if(t && !t.value)t.value='13:00';
  }catch(e){console.warn('Course Setup v2 init',e);}
});
