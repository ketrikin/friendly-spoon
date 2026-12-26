// 1. Adds the headers that make the page cross-origin isolated, so Stop and
//    input() work on static hosts that cannot send headers (GitHub Pages...).
// 2. Caches the app, the interpreter and downloaded packages for offline use.

const BUILD = new URL(self.location).searchParams.get('v')
const APP = `app-${BUILD}`
const PACKAGES = 'packages'

self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      for (const name of await caches.keys())
        if (name.startsWith('app-') && name !== APP) await caches.delete(name)
      await self.clients.claim()
    })(),
  )
})

const isolate = (response) => {
  if (response.type === 'opaque' || response.type === 'opaqueredirect' || response.type === 'error') return response
  const headers = new Headers(response.headers)
  headers.set('Cross-Origin-Opener-Policy', 'same-origin')
  headers.set('Cross-Origin-Embedder-Policy', 'require-corp')
  headers.set('Cross-Origin-Resource-Policy', 'same-origin')
  const empty = [204, 205, 304].includes(response.status)
  return new Response(empty ? null : response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

const store = (cacheName, request, response) => {
  if (response.status !== 200) return
  const copy = response.clone()
  return caches
    .open(cacheName)
    .then((cache) => cache.put(request, copy))
    .catch(() => {}) // out of quota: stay online-only
}

async function cacheFirst(event, cacheName) {
  const cache = await caches.open(cacheName)
  const hit = await cache.match(event.request)
  if (hit) return hit
  const response = await fetch(event.request)
  event.waitUntil(Promise.resolve(store(cacheName, event.request, response)))
  return response
}

async function networkFirst(event, cacheName) {
  try {
    const response = await fetch(event.request)
    event.waitUntil(Promise.resolve(store(cacheName, event.request, response)))
    return response
  } catch (error) {
    const hit = await (await caches.open(cacheName)).match(event.request)
    if (hit) return hit
    throw error
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event
  if (request.method !== 'GET' || request.headers.has('range')) return
  const url = new URL(request.url)
  if (url.origin === self.location.origin) {
    // these paths contain a hash or a version, so they never change
    const fixed = /\/(assets|pyodide\/v[^/]+)\//.test(url.pathname)
    event.respondWith((fixed ? cacheFirst : networkFirst)(event, APP).then(isolate))
  } else if (
    (url.host === 'cdn.jsdelivr.net' && url.pathname.startsWith('/pyodide/')) ||
    url.host === 'files.pythonhosted.org'
  ) {
    event.respondWith(cacheFirst(event, PACKAGES))
  } else if (url.host === 'pypi.org') {
    event.respondWith(networkFirst(event, PACKAGES))
  }
})
