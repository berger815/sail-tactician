import {copyFileSync, mkdirSync, rmSync, writeFileSync} from 'node:fs';
import {dirname,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('../',import.meta.url));
const output=resolve(root,'dist/worker');
rmSync(output,{recursive:true,force:true});
// Only ship the active app. Historical builds and saved routes stay out.
for(const file of [
  'index.html','manifest.webmanifest','service-worker.js','icons/tactician.svg',
  'src/styles/legacy.css','src/generated/tactician-core.js','src/services/pwa.js',
  'src/legacy/runtime-state.js','src/legacy/app-1.js','src/legacy/app-2.js','src/legacy/app-3.js'
]){
  const dest=resolve(output,file);
  mkdirSync(dirname(dest),{recursive:true});
  copyFileSync(resolve(root,file),dest);
}
writeFileSync(resolve(output,'_headers'),`/*
  Permissions-Policy: geolocation=(self), accelerometer=(self), gyroscope=(self), magnetometer=(self)
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
  Cache-Control: no-cache
`);
