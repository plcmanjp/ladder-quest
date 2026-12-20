// Ladder Quest 서비스워커 (S0008).
//
// 빌드 파이프라인을 타지 않는 정적 파일이다. Vite가 자산 파일명에 내용 해시를
// 붙이므로 설치할 때 HTML에서 직접 참조하는 파일만 읽고 나머지는 요청 시 채운다.
//
// 전략은 둘이다.
//   네비게이션(HTML) : network-first — 새 빌드가 다음 접속에서 바로 반영된다
//   그 외 같은 출처 자산 : cache-first — 파일명이 곧 내용이라 캐시가 항상 맞다
//
// 같은 출처에 있는 다른 Pages 앱의 캐시는 건드리지 않는다.

const CACHE = 'ladder-quest-v2'
const ROOT = new URL('./', self.location.href)

// 첫 방문에는 JS를 이미 받은 뒤에 워커가 설치된다. HTML만 저장하면 두 번째
// 접속이 오프라인일 때 빈 화면이 된다. 진입 파일 저장 후에만 HTML을 교체한다.
async function cachePage(cache, response) {
  const html = await response.clone().text()
  const files = Array.from(
    html.matchAll(/\b(?:src|href)=["'](?:\.\/)?(assets\/[\w.-]+\.(?:js|css))["']/gi),
    (m) => m[1],
  )
  if (!files.some((path) => path.endsWith('.js'))) throw new Error('Missing app entry')
  for (const path of new Set(files)) {
    const url = new URL(path, ROOT).href
    if (!(await cache.match(url))) await cache.add(url)
  }
  await Promise.all(['./', './index.html'].map((path) => cache.put(path, response.clone())))
  await pruneStaleAssets(cache, html)
}

/**
 * 이 HTML이 더는 참조하지 않는 자산을 캐시에서 지운다.
 *
 * 자산 파일명에 내용 해시가 붙어 배포마다 새 이름이 생기는데, 캐시 이름을
 * 그대로 두면 옛 번들이 계속 쌓인다 — `activate`의 정리는 **다른 이름의**
 * 캐시만 지우므로 같은 `CACHE` 안에 쌓이는 것은 건드리지 못한다.
 *
 * 새 HTML을 네트워크에서 받은 순간이 "지금 무엇이 현재인가"를 아는 유일한
 * 시점이라 그때 정리한다. 캐시 폴백으로 옛 HTML을 쓴 경우에는 부르지 않는다 —
 * 그걸로 정리하면 아직 쓰이는 자산을 지운다.
 *
 * 지우는 것은 `assets/` 아래뿐이다. 앱 셸(`index.html`·매니페스트·아이콘)은
 * 해시가 붙지 않아 이름이 그대로이고 HTML에 참조가 없을 수도 있다.
 */
async function pruneStaleAssets(cache, html) {
  const referenced = new Set(Array.from(html.matchAll(/assets\/[\w.-]+/g), (m) => m[0]))
  // 참조를 하나도 못 찾으면 정리하지 않는다. 빈 응답·파싱 실패로 캐시를
  // 통째로 비우는 편보다 조금 쌓이는 편이 낫다.
  if (referenced.size === 0) return

  // HTML이 부르는 스크립트가 나중에 불러오는 조각(현장 3D 장면, S0032)도 현재다.
  // 그 이름은 HTML에 없고 스크립트 안에 `./이름.js`로만 적힌다. 캐시에 든 스크립트를
  // 읽어 그 이름도 남긴다. 못 읽으면 조각을 지우게 되지만, 다음 온라인 접속에서
  // 다시 받으므로 앱이 깨지지는 않는다.
  for (const path of Array.from(referenced)) {
    if (!path.endsWith('.js') || typeof cache.match !== 'function') continue
    const response = await cache.match(new URL(path, self.location.href).href)
    if (response === undefined) continue
    const text = await response.text()
    for (const m of text.matchAll(/(?:\.\/|assets\/)([\w.-]+\.js)/g)) referenced.add(`assets/${m[1]}`)
  }

  for (const request of await cache.keys()) {
    const path = new URL(request.url).pathname
    const at = path.indexOf('assets/')
    if (at === -1) continue
    if (!referenced.has(path.slice(at))) await cache.delete(request)
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then(async (cache) => {
        const response = await fetch(ROOT.href, { cache: 'no-cache' })
        if (response.status !== 200) throw new Error('App shell unavailable')
        await cachePage(cache, response)
        await Promise.allSettled([cache.add('./manifest.webmanifest'), cache.add('./icon.svg')])
      })
      .then(() => self.skipWaiting()),
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys
        .filter((key) => /^ladder-quest-v\d+$/.test(key) && key !== CACHE)
        .map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  )
})

self.addEventListener('fetch', (event) => {
  const request = event.request

  // 저장·전송 의미가 있는 요청은 건드리지 않는다.
  if (request.method !== 'GET') return

  // 다른 출처는 그대로 통과시킨다. 이 게임은 외부 요청을 하지 않지만,
  // 확장 프로그램 등이 끼어들 때 워커가 개입할 이유가 없다.
  if (!request.url.startsWith(ROOT.href)) return

  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response.status === 200) {
            const copy = response.clone()
            event.waitUntil(caches.open(CACHE).then((cache) => cachePage(cache, copy)))
          }
          return response
        })
        .catch(() =>
          caches.open(CACHE).then((cache) => cache.match('./index.html')),
        ),
    )
    return
  }

  event.respondWith(
    caches.open(CACHE).then(async (cache) => {
      const hit = await cache.match(request)
      if (hit !== undefined) return hit
      return fetch(request).then((response) => {
        // 부분 응답·오류는 캐시하지 않는다. 다음에 다시 받는 편이 낫다.
        if (response.ok && response.status === 200) {
          const copy = response.clone()
          event.waitUntil(cache.put(request, copy))
        }
        return response
      })
    }),
  )
})
