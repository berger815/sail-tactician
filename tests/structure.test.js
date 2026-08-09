import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const app1 = readFileSync(new URL('../src/legacy/app-1.js', import.meta.url), 'utf8');
const app2 = readFileSync(new URL('../src/legacy/app-2.js', import.meta.url), 'utf8');

describe('application shell', () => {
  it('loads extracted assets', () => {
    expect(html).toContain('<link rel="stylesheet" href="./src/styles/legacy.css?v=map-placement-1">');
    expect(html).toContain('<script defer src="./src/generated/tactician-core.js"></script>');
    expect(html).toContain('<script defer src="./src/legacy/runtime-state.js"></script>');
    expect(html).toContain('<script defer src="./src/legacy/app-1.js?v=map-placement-1"></script>');
    expect(html).toContain('<script defer src="./src/legacy/app-2.js"></script>');
    expect(html).toContain('<script defer src="./src/legacy/app-3.js"></script>');
  });

  it('loads runtime state before application behavior', () => {
    expect(html.indexOf('./src/legacy/runtime-state.js')).toBeLessThan(html.indexOf('./src/legacy/app-1.js'));
  });

  it('contains no inline style or script blocks', () => {
    expect(html).not.toMatch(/<style(?:\s|>)/i);
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/i);
  });

  it('preserves all three product modes', () => {
    expect(html).toContain('id="modeStart"');
    expect(html).toContain('id="modePlan"');
    expect(html).toContain('id="modeRace"');
  });

  it('routes Plan and Race through the trust core with visible suppression states', () => {
    expect(app1).toContain('computeRoutePortfolio = trustCoreRoutePortfolio');
    expect(app1).toContain('TacticianCore.solveLegacyCourse');
    expect(app1).toContain("commandState:result.level==='good'?'COMMAND':result.level==='estimated'?'ESTIMATE':'NO RELIABLE SOLUTION'");
    expect(app2).toContain("trust.commandState==='NO RELIABLE SOLUTION'");
    expect(app2).toContain("trust.commandState==='ESTIMATE'");
  });
});
