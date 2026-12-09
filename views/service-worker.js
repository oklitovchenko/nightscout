'use strict';

var CACHE = '<%= locals.cachebuster %>';
const CLIENT_VERSION = '<%= locals.clientVersion %>';
const VERSIONED_ASSETS = CLIENT_VERSION ? [
    '/css/main.css',
    '/bundle/js/bundle.app.js',
    '/js/client.js'
].map(path => path + '?v=' + CLIENT_VERSION) : [];

const CACHE_LIST = [
    '/images/launch.png',
    '/images/apple-touch-icon-57x57.png',
    '/images/apple-touch-icon-60x60.png',
    '/images/apple-touch-icon-72x72.png',
    '/images/apple-touch-icon-76x76.png',
    '/images/apple-touch-icon-114x114.png',
    '/images/apple-touch-icon-120x120.png',
    '/images/apple-touch-icon-144x144.png',
    '/images/apple-touch-icon-152x152.png',
    '/images/apple-touch-icon-180x180.png',
    '/images/favicon-32x32.png',
    '/images/android-chrome-192x192.png',
    '/images/favicon-96x96.png',
    '/images/favicon-16x16.png',
    '/manifest.json',
    '/images/favicon.ico',
    '/images/mstile-144x144.png',
    '/css/ui-darkness/jquery-ui.min.css',
    '/css/jquery.tooltips.css',
    '/css/ui-darkness/images/ui-icons_ffffff_256x240.png',
    '/css/ui-darkness/images/ui-icons_cccccc_256x240.png',
    '/css/ui-darkness/images/ui-bg_inset-soft_25_000000_1x100.png',
    '/css/ui-darkness/images/ui-bg_gloss-wave_25_333333_500x100.png',
    '/bundle/js/bundle.clock.js',
    '/socket.io/socket.io.js',
    '/images/logo2.png',
    ...VERSIONED_ASSETS
];

function cacheable (response) {
  return response.ok && response.status !== 206;
}

function returnRangeRequest(request) {
  return caches
    .open(CACHE)
    .then((cache) => {
      return cache.match(request.url);
    })
    .then((res) => {
      if (!res) {
        return fetch(request);
      }
      const bytes = /^bytes=(\d+)-(\d+)?$/g.exec(
        request.headers.get('range')
      );
      if (bytes) {
        return res.arrayBuffer().then(arrayBuffer => {
          const start = Number(bytes[1]);
          const end = Number(bytes[2]) || arrayBuffer.byteLength - 1;
          return new Response(arrayBuffer.slice(start, end + 1), {
            status: 206,
            statusText: 'Partial Content',
            headers: [
              ['Content-Range', `bytes ${start}-${end}/${arrayBuffer.byteLength}`]
            ]
          });
        });
      } else {
        return res.arrayBuffer().then(arrayBuffer => new Response(null, {
          status: 416,
          statusText: 'Range Not Satisfiable',
          headers: [['Content-Range', `*/${arrayBuffer.byteLength}`]]
        }));
      }
    });
}

// Open a cache and `put()` the assets to the cache.
// Return a promise resolving when all the assets are added.
function precache() {
  return caches.open(CACHE)
    .then((cache) => {
    // if any cache requests fail, don't interrupt other requests in progress
    return Promise.all(
      CACHE_LIST.map((url) => {
        // The page already requested these exact versioned URLs.
        const request = new Request(url, {
          cache: VERSIONED_ASSETS.includes(url) ? 'default' : 'no-store'
        });
        return fetch(request).then((response) => {
          if (cacheable(response)) return cache.put(request, response);
        }).catch((err) => {
          console.log('Could not precache asset', url, err);
        });
      })
    );
  });
}

// Try to read the requested resource from cache.
// If the requested resource does not exist in the cache, fetch it from
// network and cache the response.
function fromCache(request) {
  return caches.open(CACHE).then((cache) => {
    return cache.match(request).then((matching) => {
      console.log(matching);
      if(matching){
        return matching;
      }

      return fetch(request).then(async (response) => {
        if (cacheable(response)) {
          await cache.put(request, response.clone()).catch(() => {});
        }
        return response;
      }).catch((error) => {
        // This catch() will handle exceptions thrown from the fetch() operation.
        // Note that a HTTP error response (e.g. 404) will NOT trigger an exception.
        // It will return a normal response object that has the appropriate error code set.
        console.error('Fetching failed:', error);

        throw error;
      });
    });
  });
}

// On install, cache some resources.
self.addEventListener('install', (evt) => {
  // console.log('The service worker is being installed.');
  self.skipWaiting();
  evt.waitUntil(precache());
});

function inCache(request) {
  const url = new URL(request.url);
  return url.origin === self.location.origin &&
    CACHE_LIST.includes(url.pathname + url.search);
}

self.addEventListener('fetch', (evt) => {
  if (CACHE === 'developmentMode' || evt.request.method !== 'GET' ||
      !inCache(evt.request)) return;
  if (evt.request.headers.get('range')) {
    evt.respondWith(returnRangeRequest(evt.request));
  } else {
    evt.respondWith(fromCache(evt.request));
  }
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((cacheNames) => {
      return Promise.all(
        cacheNames.map((cacheName) => {
          if (cacheName !== CACHE) {
            // console.log('Deleting out of date cache:', cacheName);
            return caches.delete(cacheName);
          }
        })
      );
    }));

});
