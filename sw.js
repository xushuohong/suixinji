/* 个人随心记 Service Worker：只缓存本站静态资源，支持离线打开页面壳；不拦截 AI 接口等跨域请求 */
const VERSION = 'v14';
const CACHE = 'sxj-' + VERSION;
// 联网时优先走网络（拿最新文件），超时或断网才回退到本机缓存
const NET_TIMEOUT = 4000;

const ASSETS = [
  './',
  './index.html',
  './css/style.css',
  './js/app.js',
  './js/store.js',
  './js/api.js',
  './js/recorder.js',
  './js/remind.js',
  './js/zip.js',
  './manifest.webmanifest',
  './icons/apple-touch-icon.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './version.json',
];

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

// 统一的缓存键：去掉查询参数（index.html 里会带 ?v=7）
function cacheKeyOf(url) {
  return url.origin + url.pathname;
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) =>
        Promise.all(
          ASSETS.map((u) =>
            fetch(new Request(u, { cache: 'reload' })).then((res) => {
              if (!res || !res.ok) throw new Error('预缓存失败: ' + u);
              return cache.put(u === './' ? './' : cacheKeyOf(new URL(u, self.location.href)), res);
            })
          )
        )
      )
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith('sxj-') && k !== CACHE)
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  // 只处理同源静态资源；大模型 / 转写接口等跨域请求交给浏览器直连
  if (url.origin !== self.location.origin) return;

  // 页面导航：网络优先，失败时回退到缓存的 index.html（离线也能打开）
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(url.href, { cache: 'no-cache' })
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((cache) => cache.put('./index.html', copy));
          }
          return res;
        })
        .catch(() => caches.match('./index.html').then((r) => r || caches.match('./')))
    );
    return;
  }

  // 其它同源静态资源：网络优先（绕过 HTTP 缓存，条件请求），拿到就更新缓存；
  // 网络失败、超时或 5xx 时才回退缓存，保证以后一联网打开就是最新版。
  const key = cacheKeyOf(url);
  event.respondWith(
    withTimeout(fetch(new Request(url.href, { cache: 'no-cache' })), NET_TIMEOUT)
      .then((res) => {
        if (res && (res.ok || res.type === 'opaqueredirect')) {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((cache) => cache.put(key, copy));
          }
          return res;
        }
        throw new Error('bad status ' + (res && res.status));
      })
      .catch(() =>
        caches.match(key, { ignoreSearch: true }).then((cached) => {
          if (cached) return cached;
          return fetch(req);
        })
      )
  );
});

// 点击定时提醒的系统通知：把已打开的 App 切到前台
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const c of list) {
        if ('focus' in c) return c.focus();
      }
      if (self.clients.openWindow) return self.clients.openWindow('./index.html');
    })
  );
});
