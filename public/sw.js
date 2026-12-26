const CACHE_NAME = 'jjm-shop-shell-v9';
const APP_BASE = new URL('./', self.registration.scope);
const OFFLINE_INDEX = new URL('index.html', APP_BASE).toString();
const APP_SHELL = ['', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'logo-jjm.png']
	.map(path => new URL(path, APP_BASE).toString());

self.addEventListener('install', event => {
	event.waitUntil(caches.open(CACHE_NAME).then(cache => cache.addAll(APP_SHELL)));
	self.skipWaiting();
});

self.addEventListener('activate', event => {
	event.waitUntil(
		caches.keys().then(keys => Promise.all(keys
			.filter(key => key.startsWith('jjm-shop-shell-') && key !== CACHE_NAME)
			.map(key => caches.delete(key))))
	);
	self.clients.claim();
});

self.addEventListener('fetch', event => {
	const request = event.request;
	const url = new URL(request.url);
	if (request.method !== 'GET' || url.origin !== self.location.origin) return;

	if (request.mode === 'navigate') {
		event.respondWith(fetch(request).then(response => {
			if (response.ok) {
				const copy = response.clone();
				void caches.open(CACHE_NAME).then(cache => cache.put(OFFLINE_INDEX, copy));
			}
			return response;
		}).catch(async () => (await caches.match(OFFLINE_INDEX)) || caches.match(APP_BASE.href)));
		return;
	}

	event.respondWith(caches.match(request).then(cached => {
		if (cached) return cached;
		return fetch(request).then(response => {
			if (response.ok && response.type === 'basic') {
				const copy = response.clone();
				void caches.open(CACHE_NAME).then(cache => cache.put(request, copy));
			}
			return response;
		}).catch(() => cached || Response.error());
	}));
});
