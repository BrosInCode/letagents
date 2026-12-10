import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { after, before, test } from 'node:test'
import { createSSRApp, h } from 'vue'
import { renderToString } from '@vue/server-renderer'
import { createServer } from 'vite'

import { createReadEvidenceReporter } from '../src/components/room/readEvidence'

// The web writes a request address in one file and the server registers the route in
// another. Most room routes have no /api prefix; a few have one. These tests read the
// server's own route patterns, so an address the server does not register fails here.

const ROOM = 'github.com/org/repo'
const ROUTE_CALL = /app\.(get|post|put|patch|delete)\(\/(\^.+?\$)\/,/g

function path(relative: string): string {
  return fileURLToPath(new URL(relative, import.meta.url))
}

function sourceFiles(dir: string, extensions: RegExp): string[] {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((name) => extensions.test(name) && !/node_modules|__tests__|\.test\.ts$/.test(name))
    .map((name) => `${dir}/${name}`)
}

/** The pattern of the one route that a server route file registers for a method. */
function serverRoute(file: string, method: string): RegExp {
  const routes = [...readFileSync(path(`../../api/routes/${file}`), 'utf8').matchAll(ROUTE_CALL)]
    .filter((match) => match[1] === method)
  assert.equal(routes.length, 1, `${file} registers one app.${method} route pattern`)
  return new RegExp(routes[0][2])
}

let vite: any
before(async () => {
  vite = await createServer({ root: path('..'), appType: 'custom', logLevel: 'silent', server: { middlewareMode: true } })
})
after(async () => { await vite?.close() })

test('the Message info card reads the address that the server registers', async (t) => {
  const Surface = (await vite.ssrLoadModule('/src/components/room/MessageInfoSurface.vue')).default
  const calls: string[] = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (url: RequestInfo | URL) => {
    calls.push(String(url))
    return { ok: true, json: async () => null } as Response
  }) as typeof fetch
  t.after(() => { globalThis.fetch = originalFetch })

  // An open card starts its read during setup.
  await renderToString(createSSRApp({ render: () => h(Surface, { open: true, roomId: ROOM, messageId: 'msg_7' }) }), {})

  assert.deepEqual(calls, ['/rooms/github.com%2Forg%2Frepo/messages/msg_7/info'])
  assert.match(calls[0], serverRoute('rooms/messages/info.ts', 'get'))
})

test('read marks go to the address that the server registers', async () => {
  const calls: Array<{ url: string; method?: string }> = []
  const reporter = createReadEvidenceReporter({
    roomIdentifier: ROOM,
    fetchFn: (async (url: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(url), method: init?.method })
      return { ok: true } as Response
    }) as typeof fetch,
    storage: { getItem: () => null, setItem() {}, removeItem() {} },
    scheduleFlush: () => () => {},
  })
  reporter.qualify(5, null)
  await reporter.flush()

  assert.deepEqual(calls, [{ url: '/rooms/github.com%2Forg%2Frepo/messages/read', method: 'PUT' }])
  assert.match(calls[0].url, serverRoute('rooms/messages/reads.ts', 'put'))
})

test('each /api/rooms or /api/projects address in the web has a server route with that prefix', () => {
  const prefixed = sourceFiles(path('../../api'), /\.ts$/)
    .flatMap((file) => [...readFileSync(file, 'utf8').matchAll(ROUTE_CALL)])
    .filter((match) => /^\^\\\/api\\\/(rooms|projects)\\\//.test(match[2]))
    .map((match) => new RegExp(match[2]))
  assert.ok(prefixed.length > 0, 'the server registers routes with the /api prefix')

  const unknown: string[] = []
  for (const file of sourceFiles(path('../src'), /\.(ts|vue)$/)) {
    for (const [, address] of readFileSync(file, 'utf8').matchAll(/[`'"](\/api\/(?:rooms|projects)\/[^`'"]*)[`'"]/g)) {
      // A sample request path: each `${...}` part becomes one path segment.
      const sample = address.replace(/\$\{[^}]*\}/g, 'x')
      if (!prefixed.some((route) => route.test(sample))) unknown.push(`${file.split('/src/web/')[1]}: ${address}`)
    }
  }
  assert.deepEqual(unknown, [], 'no server route has this address; most room routes have no /api prefix (use roomPath)')
})
