import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { solveLegacyCourse, fixedWindModel } from '../src/index.js';
const saved=JSON.parse(readFileSync(new URL('../tactician-route-2026-06-28.json',import.meta.url)));
const demo={pinA:{lat:33.8422,lon:-78.6103},pinB:{lat:33.8393,lon:-78.6054},
  wpts:[{lat:33.8271,lon:-78.6193,rounding:'port'}]};
const rad=Math.PI/180;
const point=(a,b,f)=>({lat:a.lat+(b.lat-a.lat)*f,lon:a.lon+(b.lon-a.lon)*f});
const vector=(a,b)=>[(b.lon-a.lon)*rad*6371000*Math.cos((a.lat+b.lat)*rad/2),(b.lat-a.lat)*rad*6371000];
const dir=([x,y])=>Math.atan2(x,y)/rad;
const delta=(to,from)=>(to-from+540)%360-180;
const speeds=[6,10,15,20,25];
// Independent interpolation of the saved boat's table and forward integration.
function interp(keys,x,at){
  const hi=keys.find(k=>k>=x)??keys.at(-1),lo=keys.findLast(k=>k<=x)??keys[0];
  return hi===lo?at(lo):((hi-x)*at(lo)+(x-lo)*at(hi))/(hi-lo);
}
const table=saved.polar.table,angles=Object.keys(table).map(Number).sort((a,b)=>a-b);
let failures=0;
for(const [name,c,twd,tws] of [['Little River',demo,215,12],['June triangle',saved.course,196,18]]){
 let runs=0,missing=0,wrong=0,maxMiss=0,maxDisplayedMiss=0,maxTime=0;
 for(const mirror of [false,true])for(const shift of [0,-25,25,-90,90,180])for(const drift of [0,1])for(const frac of [.05,.5,.95]){
  const sign=mirror?-1:1;
  const wind=(sign*(twd+shift)+720)%360,leeway=drift*3;
  const origin=point(c.pinA,c.pinB,frac),targets=[...structuredClone(c.wpts),point(c.pinA,c.pinB,.5)];
  if(mirror)for(const p of [origin,...targets]){
    p.lon=2*c.pinA.lon-p.lon;
    if(p.rounding)p.rounding='stbd';
  }
  const {solution,reason}=solveLegacyCourse({origin,targets,windModel:fixedWindModel({direction:wind,speed:tws}),
    polarTable:table,windSpeeds:speeds,currentSetDegrees:mirror?270:90,currentDriftKnots:drift,leewayDegrees:leeway});
  runs++;
  if(!solution){missing++;console.log('rejected',shift,frac,drift,reason);continue}
  assert.equal(solution.legs.length,targets.length);
  let time=0,prev;
  for(const [i,leg] of solution.legs.entries()){
    assert.deepEqual(vector(leg.path.at(-1),targets[i]),[0,0]);
    for(let j=1;j<leg.path.length;j++){
      const d=vector(leg.path[j-1],leg.path[j]),track=dir(d);
      if(i&&j===1){
        const turn=leg.roundingTurnDegrees;
        if(!(turn*sign<0 && turn*sign>=-200 && Math.abs(delta(track,prev+turn))<.1))wrong++;
      }
      prev=track;
      const helm=j===1?leg.firstHeading:leg.lastHeading,twa=delta(helm,wind);
      const bsp=interp(angles,Math.abs(twa),a=>interp(speeds,tws,s=>table[a][speeds.indexOf(s)]));
      const through=(helm+Math.sign(twa)*leeway)*rad;
      const vx=(Math.sin(through)*bsp+sign*drift)*1852/3600,vy=Math.cos(through)*bsp*1852/3600;
      const t=(vx*d[0]+vy*d[1])/(vx*vx+vy*vy);
      assert(t>0);
      const shown=Math.round(helm*10)/10;
      const shownAngle=(shown+Math.sign(delta(shown,wind))*leeway)*rad;
      const shownSpeed=interp(angles,Math.abs(delta(shown,wind)),a=>interp(speeds,tws,s=>table[a][speeds.indexOf(s)]));
      const sx=Math.sin(shownAngle)*shownSpeed+sign*drift,sy=Math.cos(shownAngle)*shownSpeed;
      maxDisplayedMiss=Math.max(maxDisplayedMiss,Math.abs(sx*d[1]-sy*d[0])/Math.hypot(sx,sy));
      maxMiss=Math.max(maxMiss,Math.hypot(vx*t-d[0],vy*t-d[1]));
      time+=t;
    }
    time+=leg.type==='tack'?20:leg.type==='gybe'?12:0;
  }
  maxTime=Math.max(maxTime,Math.abs(time-solution.totalEtaSeconds));
  if(!mirror&&!shift&&!drift&&frac===.5)console.log(name,solution.legs.map(l=>[l.type,l.firstHeading,l.lastHeading,Math.round(l.etaSeconds)]));
 }
 console.log(name,{runs,missing,wrong,maxMiss,maxDisplayedMiss,maxTime});
 if(missing||wrong||maxDisplayedMiss>6||maxMiss>2||maxTime>2)failures++;
}
assert.equal(failures,0);
