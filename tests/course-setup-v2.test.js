import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const patch=readFileSync(new URL('../src/legacy/app-3.js',import.meta.url),'utf8');

describe('Course Setup v2 race-day containment',()=>{
  it('uses CRS as the single live draft for typed course coordinates',()=>{
    expect(patch).toContain("CRS.pinA=courseV2Pair('cALat','cALon')");
    expect(patch).toContain("CRS.pinB=courseV2Pair('cBLat','cBLon')");
    expect(patch).toContain("el.addEventListener('input',syncCourseDraftFromForm)");
  });

  it('uses one bounds function for rendering and tap inversion without a location fallback',()=>{
    const bounds=patch.slice(patch.indexOf('getBounds=function(){'),patch.indexOf('// Commit the draft'));
    expect(bounds).toContain("const editingCourse=!!COURSE_EDIT||!!(mapPlacement&&mapPlacement.context==='course')");
    expect(bounds).not.toContain('33.8422');
    expect(bounds).not.toContain('-78.6103');
    expect(patch).toContain("toast('Set one coordinate or turn on GPS before opening the map')");
  });

  it('does not manufacture a boat position when a course is saved',()=>{
    const save=patch.slice(patch.indexOf('saveCourse=function(){'),patch.indexOf('function installCourseV2Inputs'));
    expect(save).not.toContain('midLL(');
    expect(save).toContain("if(!courseV2HasLiveGps()&&WIND.src!=='Demo'){NAV.lat=null;NAV.lon=null");
  });
});
