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

const CACHE = 'ladder-quest-v3'
const RECOVERY = CACHE + '-recovery'
const ROOT = new URL('./', self.location.href)

// Android 종료 후 open은 성공해도 해당 캐시의 모든 읽기가 UnknownError로
// 실패할 수 있다. 원본은 건드리지 않고 이 게임에만 별도 캐시 하나를 쓴다.
async function appCache() {
  if (await caches.has(RECOVERY)) {
    try {
      const restored = await caches.open(RECOVERY)
      // 갱신 도중 끊겨 진입 문서까지 저장하지 못했다면 기존 캐시가 우선이다.
      if (await restored.match('./index.html')) return { cache: restored, alternate: CACHE }
    } catch { /* 기존 캐시도 확인한다. */ }
  }
  try {
    const cache = await caches.open(CACHE)
    await cache.match('./index.html')
    return { cache }
  } catch (error) {
    if (error.name !== 'UnknownError') throw error
    const restored = await caches.open(RECOVERY)
    await restored.match('./index.html')
    return { cache: restored }
  }
}

async function validAsset(url, response) {
  if (response.status !== 200 || response.redirected) return false
  const path = new URL(url).pathname
  if (!/\.(js|css)$/.test(path)) return true
  const type = response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase()
  if (path.endsWith('.js') && type !== 'text/javascript' && type !== 'application/javascript') return false
  if (path.endsWith('.css') && type !== 'text/css') return false
  // 정적 호스트가 오류 문서를 상태 200과 요청 파일의 MIME으로 돌려줄 수 있다.
  const text = (await response.clone().text()).trim()
  if (!text || text.startsWith('<')) return false
  // 현재 Vite 번들의 시작점과 끝을 확인한다. 오류 문구와 중간에 잘린 파일을 배제한다.
  if (/\/index-[\w-]+\.js$/.test(path)) {
    return /document\.querySelector\(["']#app["']\)/.test(text) && /export\s*\{[^{}]+\};?$/.test(text)
  }
  if (/\/scene3d-[\w-]+\.js$/.test(path)) return /export\s*\{[^{}]*createScene3d\s*\};?$/.test(text)
  return true
}

function pageFiles(html) {
  return new Set(Array.from(
    html.matchAll(/\b(?:src|href)=["'](?:\.\/)?(assets\/[\w.-]+\.(?:js|css))["']/gi),
    (m) => m[1],
  ))
}

// 첫 방문에는 JS를 이미 받은 뒤에 워커가 설치된다. HTML만 저장하면 두 번째
// 접속이 오프라인일 때 빈 화면이 된다. 진입 파일 저장 후에만 HTML을 교체한다.
async function cachePage(cache, response) {
  if (response.status !== 200 || response.redirected ||
      !/^text\/html\s*(;|$)/i.test(response.headers.get('Content-Type'))) {
    throw new Error('App shell unavailable')
  }
  const html = (await response.clone().text()).replace(/<!--[\s\S]*?-->/g, '')
  // Vite가 만든 앱 문서만 허용한다. 오류 페이지나 링크만 있는 문서는 제외한다.
  if (!/<div\s+id=["']app["']/i.test(html) ||
      !/<script\b(?=[^>]*\stype=["']module["'])[^>]*\ssrc=["'](?:\.\/)?assets\/index-[\w-]+\.js["']/i.test(html)) {
    throw new Error('Missing app entry')
  }
  const files = pageFiles(html)
  const ready = []
  const entry = html.match(/<script\b[^>]*\ssrc=["'](?:\.\/)?(assets\/index-[\w-]+\.js)["'][^>]*>/i)
  const integrity = entry?.[0].match(/\sintegrity=["'](sha384-[A-Za-z0-9+/=]+)["']/i)?.[1]
  for (const path of files) {
    const url = new URL(path, ROOT).href
    if (await cache.match(url)) continue
    const asset = await fetch(url, { redirect: 'error', integrity: path === entry?.[1] ? integrity : undefined })
    if (!(await validAsset(url, asset))) throw new Error('App asset unavailable')
    ready.push([url, asset])
  }
  const current = await cache.match('./index.html')
  const previous = current ? await current.text() : ''
  for (const [url, asset] of ready) await cache.put(url, asset)
  // 재시작에 쓰는 index.html을 마지막에 교체한다. 실패하면 이전 자산을 유지한다.
  await cache.put('./', response.clone())
  await cache.put('./index.html', response.clone())
  // 먼저 열린 탭이 아직 이전 JS를 요청하지 않았을 수 있다. 동일 빌드의
  // 반복 접속은 세대 교체가 아니므로 직전 세대도 그때까지 계속 남긴다.
  const oldFiles = pageFiles(previous)
  if (files.size !== oldFiles.size || [...files].some((file) => !oldFiles.has(file))) {
    await pruneStaleAssets(cache, html + '\n' + previous)
  }
}

// 3D를 한 번이라도 받아 둔 기기는 지금 문서가 부르는 3D 조각도 미리 받아 둔다
// (ORDER-077). 조각은 처음 요청할 때만 저장하므로, 새 판으로 바뀐 뒤 라운드를
// 열기 전에 오프라인이 되면 새 조각이 없어 2D로 진행했다. 3D를 쓴 적 없는 기기는
// 지금처럼 받지 않는다(약 530 KB). 이미 있으면 아무것도 받지 않고, 실패해도 다음
// 접속에서 다시 시도한다. 문서 응답은 이것을 기다리지 않고, 설치는 정해 둔 시간까지만
// 기다린다. 어느 쪽도 이것 때문에 실패하지 않는다.
//
// 3D를 쓴 적이 있다는 것은 조각 자체가 아니라 `assets/` 밖의 표시로 기억한다.
// 조각은 세대가 바뀌면 정리(pruneStaleAssets)되므로, 미리 받기가 한 번 실패한 채
// 두 세대가 지나면 조각으로는 사용 이력을 알 수 없게 된다. 정리는 `assets/`만 지운다.
// 지금 빌드는 3D 조각이 진입 파일 말고 다른 조각을 부르지 않는다.
const SCENE_MARK = './scene3d-used'
const SCENE_WAIT_MS = 15000

function isScene(url) {
  return /\/assets\/scene3d-[\w-]+\.js$/.test(new URL(url, ROOT).pathname)
}

function markScene(cache) {
  return cache.put(SCENE_MARK, new Response('1', { headers: { 'Content-Type': 'text/plain' } }))
}

async function usedScene(cache, alternate) {
  const holds = async (one) => Boolean(await one.match(SCENE_MARK)) ||
    (await one.keys()).some(({ url }) => isScene(url))
  if (await holds(cache)) return true
  // 복구 캐시로 옮긴 직후에는 원래 캐시에만 이력이 있다.
  if (!alternate) return false
  try {
    return await caches.has(alternate) && await holds(await caches.open(alternate))
  } catch {
    return false
  }
}

// 확인을 마친 진입 파일. 같은 판에서 접속할 때마다 큰 진입 파일을 다시 읽지 않는다.
let warmed
async function prefetchScene(cache, alternate) {
  if (!(await usedScene(cache, alternate))) return
  if (!(await cache.match(SCENE_MARK))) await markScene(cache)
  const page = await cache.match('./index.html')
  if (!page) return
  const html = (await page.text()).replace(/<!--[\s\S]*?-->/g, '')
  const entry = html.match(/<script\b[^>]*\ssrc=["'](?:\.\/)?(assets\/index-[\w-]+\.js)["'][^>]*>/i)?.[1]
  if (!entry) return
  const entryUrl = new URL(entry, ROOT).href
  if (warmed?.cache === cache && warmed.entry === entryUrl) return
  const script = await cache.match(entryUrl)
  if (!script) return
  const names = new Set(Array.from((await script.text()).matchAll(/(?:\.\/|assets\/)(scene3d-[\w-]+\.js)/g), (m) => m[1]))
  for (const name of names) {
    const url = new URL('assets/' + name, ROOT).href
    if (await cache.match(url)) continue
    const response = await fetch(url, { redirect: 'error' })
    if (!(await validAsset(url, response))) return
    await cache.put(url, response)
  }
  warmed = { cache, entry: entryUrl }
}

// 여러 탭이 한꺼번에 열려도 한 번만 받는다.
let pendingScene
function warmScene() {
  pendingScene ??= appCache()
    .then(({ cache, alternate }) => prefetchScene(cache, alternate))
    .catch(() => {})
    .finally(() => { pendingScene = undefined })
  return pendingScene
}

function within(ms, task) {
  let timer
  return Promise.race([task, new Promise((resolve) => { timer = setTimeout(resolve, ms) })])
    .finally(() => clearTimeout(timer))
}

// 시작 경로와 index.html은 같은 정적 문서다. 동시에 접속한 탭이 서로의
// 진입 파일을 정리하지 않도록, 준비 중인 한 번의 갱신 결과를 복제해 보낸다.
let pendingPage
// 네비게이션 문서는 HTTP 캐시를 서버에 다시 확인하고 받는다 (ORDER-075). GitHub
// Pages가 문서에 max-age=600을 붙여, 기본 모드로 받으면 직전에 연 브라우저가
// 배포 뒤에도 최대 10분 옛 판을 연다. 바뀌지 않았으면 서버가 304로 답한다.
// default가 아닌 모드는 브라우저가 고른 그대로 보낸다. 새로 고침(no-cache,
// reload)은 이미 다시 확인하고, 뒤로 가기 같은 history 이동(force-cache)은
// 브라우저가 일부러 옛 문서를 쓰려는 것이라 건드리지 않는다.
function fetchPage(request) {
  return request.cache === 'default' ? fetch(request, { cache: 'no-cache' }) : fetch(request)
}

async function navigate(request) {
  const selected = await appCache().catch(() => undefined)
  if (!selected) return fetchPage(request)
  const { cache } = selected
  let response
  try {
    response = await fetchPage(request)
    await cachePage(cache, response)
    return response
  } catch (error) {
    const saved = await cache.match('./index.html')
    if (saved) return saved
    if (response && (response.status !== 200 || error.name === 'QuotaExceededError')) return response
    return new Response('게임을 불러올 수 없습니다. 연결을 확인하고 다시 열어 주세요.', {
      status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    })
  }
}

/**
 * 현재와 직전 HTML이 모두 참조하지 않는 자산을 캐시에서 지운다.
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
  // v2 전환용 목록은 v3가 계속 보관해야 하는 현재 문서의 의존성이 아니다.
  html = html.replace(/<script\s+data-v2-recovery\b[^>]*>[\s\S]*?<\/script>/gi, '')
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

// v2 탭도 활성화 직후부터 새 워커를 쓴다. 그 탭이 쓰는 해시 자산을 넘겨받되
// 이전 문서 자체나 오류 응답으로 새 버전의 캐시를 덮어쓰지 않는다.
async function retainV2Assets(cache) {
  if (!(await caches.keys()).includes('ladder-quest-v2')) return
  const old = await caches.open('ladder-quest-v2')
  for (const { url } of await old.keys()) {
    if (!url.startsWith(ROOT.href + 'assets/') || !/\.(js|css)$/.test(url) || await cache.match(url)) continue
    const asset = await old.match(url)
    if (asset && await validAsset(url, asset)) await cache.put(url, asset)
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    appCache()
      .then(async ({ cache, alternate }) => {
        const response = await fetch(ROOT.href, { cache: 'no-cache' })
        await cachePage(cache, response)
        await retainV2Assets(cache)
        await Promise.allSettled([cache.add('./manifest.webmanifest'), cache.add('./icon.svg')])
        await within(SCENE_WAIT_MS, prefetchScene(cache, alternate).catch(() => {}))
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

  const path = new URL(request.url).pathname
  if (path === ROOT.pathname || path === ROOT.pathname + 'index.html') {
    if (request.mode !== 'navigate') return
    pendingPage ??= navigate(request).finally(() => { pendingPage = undefined })
    event.respondWith(pendingPage.then((response) => response.clone()))
    event.waitUntil(pendingPage.then(warmScene, warmScene))
    return
  }
  if (request.mode === 'navigate') return

  event.respondWith(
    appCache().catch(() => undefined).then(async (selected) => {
      if (!selected) return fetch(request)
      const { cache, alternate } = selected
      let hit = await cache.match(request).catch(() => undefined)
      // 복구 캐시가 일부 자산만 잃었다면 원래 캐시의 같은 요청을 찾는다.
      if (hit === undefined && alternate && path.startsWith(ROOT.pathname + 'assets/')) {
        try {
          if (await caches.has(alternate)) hit = await (await caches.open(alternate)).match(request)
        } catch { /* 원본도 읽지 못하면 기존 온라인 경로를 쓴다. */ }
      }
      if (hit !== undefined) return hit
      return fetch(request).then(async (response) => {
        // 부분 응답·오류는 캐시하지 않는다. 다음에 다시 받는 편이 낫다.
        if (await validAsset(request.url, response)) {
          const copy = response.clone()
          event.waitUntil(cache.put(request, copy).then(() => isScene(request.url) ? markScene(cache) : undefined))
        }
        return response
      })
    }),
  )
})
