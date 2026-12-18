import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const html=readFileSync(new URL('../index.html',import.meta.url),'utf8');
const css=readFileSync(new URL('../src/styles/legacy.css',import.meta.url),'utf8');
const app=readFileSync(new URL('../src/legacy/app-1.js',import.meta.url),'utf8');

describe('course setup continuity',()=>{
  it('treats Course editing as a cancellable transaction',()=>{
    expect(html).toContain('onclick="cancelCourseEdit()">Cancel</button>');
    expect(app).toContain('COURSE_EDIT={snapshot:cloneCourseState()');
    expect(app).toContain('applyCourseState(session.snapshot)');
    expect(app).toContain("if(bg.id==='mCourse')cancelCourseEdit()");
    expect(app).toContain("value===null||value===undefined||value===false||value===''");
  });

  it('does no solver or persistence work for each placement tap',()=>{
    const mapTapStart=app.indexOf('function mapTapAdd(');
    const placementTap=app.slice(mapTapStart,app.indexOf('\n  if(planStartTapArmed)',mapTapStart));
    expect(placementTap).not.toContain('refreshOptPath()');
    expect(placementTap).not.toContain('saveState()');
    expect(app).toContain('if(COURSE_EDIT)return optPath;');
    expect(app).toContain('if(COURSE_EDIT)return ACTIVE_RACE_SOLUTION;');
  });

  it('isolates setup from live Race controls and accidental blank-map edits',()=>{
    expect(css).toContain('.app.map-placement-active .mode-tog{pointer-events:none');
    expect(css).toContain('.app.map-placement-active #sensorPanel');
    expect(css).toContain('.app.map-placement-active .toolbar{display:none!important}');
    expect(app).toContain('Blank Race-map taps are navigation gestures only');
    expect(app).toContain('if(mapPlacement){lastTap=0;');
  });

  it('cleans transient state before suspension persistence',()=>{
    const lifecycle=app.slice(app.indexOf("window.addEventListener('beforeunload'"),app.indexOf('// ── CANVAS / TILES'));
    expect(lifecycle.indexOf('cancelMapPlacement')).toBeLessThan(lifecycle.lastIndexOf('saveState()'));
    expect(lifecycle.indexOf('discardCourseEdit')).toBeLessThan(lifecycle.lastIndexOf('saveState()'));
  });
});

describe('race-day lifecycle containment',()=>{
  it('removes all motion listeners and bounds the tile cache',()=>{
    expect(app).toContain("window.removeEventListener('devicemotion',onMotion,true)");
    expect(app).toContain("if(r==='granted'&&sensorsOn)window.addEventListener('devicemotion',onMotion,true)");
    expect(app).toContain('imuAccBuf.length=0');
    expect(app).toContain('const TILE_CACHE_MAX=196');
  });

  it('persists the selected mode and race timer',()=>{
    expect(app).toContain('race:{on:RACE.on,epoch:RACE.epoch,started:RACE.started,finishedAt:RACE.finishedAt,splits:RACE.splits}');
    expect(app).toContain('setMode(restoredMode,true)');
    expect(app).toContain('saveState();');
  });

  it('keeps one Plan-to-Race publication path',()=>{
    expect(app.match(/computeActiveRaceSolution\('plan-analysis'/g)||[]).toHaveLength(0);
    expect(app.match(/computeActiveRaceSolution\('plan-unified'/g)||[]).toHaveLength(1);
  });
});
