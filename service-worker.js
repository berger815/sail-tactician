'use strict';

const CACHE_NAME='tactician-shell-helm-4';
const SHELL=[
  './','./index.html','./manifest.webmanifest',
  './icons/tactician.svg',
  './src/styles/legacy.css?v=helm-4','./src/generated/tactician-core.js',
  './src/legacy/runtime-state.js','./src/legacy/app-1.js?v=helm-4','./src/legacy/app-2.js?v=helm-4','./src/legacy/app-3.js?v=helm-4',
  './src/services/pwa.js'
];

self.addEventListener('install',(event)=>{
  event.waitUntil(caches.open(CACHE_NAME).then((cache)=>cache.addAll(SHELL)).then(()=>self.skipWaiting()));
});

self.addEventListener('activate',(event)=>{
  event.waitUntil(caches.keys()
    .then((keys)=>Promise.all(keys.filter((key)=>key.startsWith('tactician-shell-')&&key!==CACHE_NAME).map((key)=>caches.delete(key))))
    .then(()=>self.clients.claim()));
});

self.addEventListener('fetch',(event)=>{
  if(event.request.method!=='GET'||new URL(event.request.url).origin!==self.location.origin)return;
  // Network-first prevents an installed race-day app from mixing a fresh HTML
  // shell with stale routing code. Every successful response refreshes the
  // versioned cache; offline use falls back to that internally consistent set.
  event.respondWith(fetch(event.request)
    .then((response)=>{
      if(response&&response.ok){
        const copy=response.clone();
        event.waitUntil(caches.open(CACHE_NAME).then((cache)=>cache.put(event.request,copy)));
      }
      return response;
    })
    .catch(()=>caches.match(event.request).then((cached)=>cached||(event.request.mode==='navigate'?caches.match('./index.html'):undefined))));
});
