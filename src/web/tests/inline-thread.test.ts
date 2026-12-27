import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createRenderer, createSSRApp, h, nextTick, reactive, ssrContextKey } from 'vue'
import { renderToString } from '@vue/server-renderer'
import { createServer, type ViteDevServer } from 'vite'

let vite: ViteDevServer
before(async () => {
  ;(globalThis as any).localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} }
  ;(globalThis as any).window = Object.assign(new EventTarget(), { setTimeout, clearTimeout, localStorage: globalThis.localStorage })
  ;(globalThis as any).document = Object.assign(new EventTarget(), { visibilityState: 'visible', hasFocus: () => true })
  vite = await createServer({ root: fileURLToPath(new URL('..', import.meta.url)), appType: 'custom', logLevel: 'silent', server: { middlewareMode: true } })
})
after(async () => { await vite?.close() })
const message = (id: string, text: string, root = id) => ({ id, text, sender: 'Ada', source: 'browser', timestamp: '2026-10-09T12:00:00Z', attachments: [], thread_root_id: root })

test('the room keeps owners and orphan replies visible, with nested replies behind the owner control', async () => {
  const Component = (await vite.ssrLoadModule('/src/components/room/MessageList.vue')).default
  const html = await renderToString(createSSRApp({ render: () => h(Component, {
    messages: [message('msg_1', 'Root message'), message('msg_2', 'Hidden nested reply', 'msg_1'), message('msg_3', 'Orphan reply', 'msg_99')],
    roomIdentifier: 'test', hasOlderMessages: false, isLoadingOlderMessages: false, searchQuery: '',
  }) }))
  assert.match(html, /Root message/)
  assert.match(html, /Orphan reply/)
  assert.doesNotMatch(html, /Hidden nested reply/)
  assert.match(html, /aria-expanded="false"[^>]*aria-controls="web-thread-msg_1"/)
})

test('inline replies omit the implicit root quote but retain explicit reply references and an independent composer', async () => {
  const Component = (await vite.ssrLoadModule('/src/components/room/InlineThread.vue')).default
  const parent = message('msg_1', 'Root message')
  const html = await renderToString(createSSRApp({ render: () => h(Component, {
    parent, roomIdentifier: 'test', active: true,
    messages: [{ ...message('msg_2', 'First reply', 'msg_1'), reply_to: parent },
      { ...message('msg_3', 'Second reply', 'msg_1'), reply_to: message('msg_2', 'Quoted reply') }],
  }, { composer: ({ parent }: any) => h('textarea', { 'aria-label': `Reply to ${parent.sender}` }) }) }))
  assert.match(html, /tabindex="0" aria-label="Thread replies"/)
  assert.equal((html.match(/class="reply-preview"/g) || []).length, 1)
  assert.match(html, /Quoted reply/)
  assert.match(html, /aria-label="Reply to Ada"/)
  assert.match(html, /class="inline-thread-latest"[^>]*disabled[^>]*aria-hidden="true"/, "the unavailable latest control keeps its layout footprint but is inaccessible")
})

test('a delayed thread send stays routed to its original room and does not insert into a different room', async () => {
  const { createRoomMessageActions } = await vite.ssrLoadModule('/src/composables/room/messageActions.ts')
  const state = await vite.ssrLoadModule('/src/composables/room/state.ts')
  const originalFetch = globalThis.fetch
  let finish!: (response: Response) => void
  let requestUrl = ''
  let requestBody: any
  globalThis.fetch = (async (url: string, options: RequestInit) => {
    if (!url.endsWith('/messages')) return new Response('{}', { status: 200 })
    requestUrl = url; requestBody = JSON.parse(options.body as string)
    return new Promise<Response>(resolve => { finish = resolve })
  }) as typeof fetch
  try {
    state.room.value = { identifier: 'room-a' }
    state.replaceRoomMessages([])
    const pending = createRoomMessageActions().sendMessage('Reply', 'Ada', null, 'msg_1', [], 'msg_1')
    assert.equal(requestUrl, '/rooms/room-a/messages')
    assert.equal(requestBody.thread_root_id, 'msg_1')
    state.room.value = { identifier: 'room-b' }
    finish(new Response(JSON.stringify(message('msg_2', 'Reply', 'msg_1')), { status: 200 }))
    assert.equal(await pending, true)
    assert.deepEqual(state.messages.value, [])
  } finally { globalThis.fetch = originalFetch; state.room.value = null }
})

test('chat and thread order follow time across the ISO and Postgres text the server sends', async () => {
  const { createRoomMessageActions } = await vite.ssrLoadModule('/src/composables/room/messageActions.ts')
  const { mergeMessages } = await vite.ssrLoadModule('/src/composables/room/data.ts')
  const state = await vite.ssrLoadModule('/src/composables/room/state.ts')
  const MessageList = (await vite.ssrLoadModule('/src/components/room/MessageList.vue')).default
  const InlineThread = (await vite.ssrLoadModule('/src/components/room/InlineThread.vue')).default
  const at = (id: string, timestamp: string, root = id) => ({ ...message(id, `Body ${id}`, root), timestamp })
  const order = (html: string) => [...new Set([...html.matchAll(/Body (msg_\d+)/g)].map(match => match[1]))]
  const originalFetch = globalThis.fetch
  try {
    for (const root of [undefined, 'msg_1']) {
      state.room.value = { identifier: 'room-a' }
      // A fetched page: stored rows carry Postgres time text.
      state.replaceRoomMessages(mergeMessages([], [at('msg_2', '2026-12-26 07:00:00.25+00', root)]))
      // This page's own send has no client_message_id, so its answer carries ISO time text.
      globalThis.fetch = (async (_url: string, options: RequestInit) => {
        assert.equal('client_message_id' in JSON.parse(options.body as string), false)
        return new Response(JSON.stringify(at('msg_3', '2026-12-26T08:00:00.000Z', root)), { status: 200 })
      }) as typeof fetch
      assert.equal(await createRoomMessageActions().sendMessage('Body msg_3', 'Ada'), true)
      // Live events. A send with a client_message_id carries Postgres time text. The last two share one instant.
      state.appendRoomMessage(at('msg_4', '2026-12-26 09:00:00+00', root))
      state.appendRoomMessage(at('msg_6', '2026-12-26 09:00:01+00', root))
      state.appendRoomMessage(at('msg_5', '2026-12-26T09:00:01.000Z', root))
      const messages = [...state.messages.value]
      const html = await renderToString(createSSRApp({ render: () => root
        ? h(InlineThread, { parent: message(root, 'Root message'), roomIdentifier: 'room-a', active: true, messages })
        : h(MessageList, { messages, roomIdentifier: 'room-a', hasOlderMessages: false, isLoadingOlderMessages: false, searchQuery: '' }) }))
      assert.deepEqual(order(html), ['msg_2', 'msg_3', 'msg_4', 'msg_5', 'msg_6'], root ? 'thread' : 'chat')
    }
  } finally {
    globalThis.fetch = originalFetch
    state.room.value = null
    state.replaceRoomMessages([])
  }
})

const renderer = createRenderer<any, any>({ patchProp() {}, insert() {}, remove() {}, createElement: () => ({}), createText: () => ({}), createComment: () => ({}), setText() {}, setElementText() {}, parentNode: () => null, nextSibling: () => null })
function mountSetup(Component: any, props: any) {
  let vm: any
  const state = reactive(props)
  const events: Array<[string, unknown]> = []
  const app = renderer.createApp({ setup() {
    vm = Component.setup(state, { expose() {}, emit: (name: string, value: unknown) => events.push([name, value]) })
    return () => h('div')
  } })
  app.provide(ssrContextKey, { modules: new Set() })
  app.mount({})
  return { vm, props: state, events, close: () => app.unmount() }
}

test('Safari keyboard layout keeps thread controls focused and restores the main composer after dismissal', async () => {
  const { useRoomViewport } = await vite.ssrLoadModule('/src/pages/room/useRoomViewport.ts')
  const originals = { window: globalThis.window, document: globalThis.document }
  const viewport = Object.assign(new EventTarget(), { height: 780, offsetTop: 0, scale: 1 })
  const body = { closest: () => null }
  const composerTarget = (inline: boolean) => ({ closest: () => ({ classList: { contains: () => inline } }) })
  const documentStub = { body, activeElement: body as any, documentElement: { clientHeight: 844 } }
  const windowStub = { innerHeight: 844, visualViewport: viewport }
  Object.assign(globalThis, { window: windowStub, document: documentStub })
  const surface = mountSetup({ setup: useRoomViewport }, {})
  let mounted = true
  try {
    const vm = surface.vm
    assert.equal(vm.keyboardOpen.value, false, 'browser toolbar space does not hide navigation')
    documentStub.activeElement = composerTarget(true)
    vm.syncRoomViewport()
    assert.equal(vm.hideMainComposer.value, false, 'focus alone also supports a hardware keyboard')
    viewport.height = 320
    viewport.offsetTop = 68
    viewport.dispatchEvent(new Event('resize'))
    assert.equal(vm.keyboardOpen.value, true)
    assert.equal(vm.hideMainComposer.value, true)
    assert.equal(vm.compactViewport.value, true)
    assert.equal(vm.compactComposer.value, true)
    assert.deepEqual(vm.roomViewportStyle.value, { '--room-viewport-height': '320px', '--room-viewport-top': '68px' })

    documentStub.activeElement = body
    viewport.offsetTop = 80
    viewport.dispatchEvent(new Event('scroll'))
    assert.equal(vm.hideMainComposer.value, true, 'touch send and picker focus gaps retain thread ownership')
    documentStub.activeElement = composerTarget(true)
    vm.syncRoomViewport()
    assert.equal(vm.hideMainComposer.value, true, 'thread menu and send controls remain in the same composer')
    documentStub.activeElement = composerTarget(false)
    vm.syncRoomViewport()
    assert.equal(vm.hideMainComposer.value, false, 'focusing the main composer reveals its draft')
    assert.equal(vm.compactComposer.value, true, 'the main draft also fits a short software-keyboard viewport')
    documentStub.activeElement = { closest: () => null }
    vm.syncRoomViewport()
    assert.equal(vm.compactComposer.value, false, 'header search and other fields keep their focused controls visible')
    documentStub.activeElement = composerTarget(true)
    vm.syncRoomViewport()
    viewport.scale = 2
    viewport.height = 200
    viewport.dispatchEvent(new Event('resize'))
    assert.equal(vm.roomViewportStyle.value['--room-viewport-height'], '320px', 'pinch zoom does not reflow the room')
    assert.equal(vm.hideMainComposer.value, true)
    viewport.height = 390
    viewport.dispatchEvent(new Event('resize'))
    assert.equal(vm.keyboardOpen.value, false, 'dismissing the keyboard while zoomed restores navigation')
    assert.equal(vm.hideMainComposer.value, false, 'the main draft is restored before zoom returns to normal')
    assert.equal(vm.compactComposer.value, false)
    assert.equal(vm.roomViewportStyle.value['--room-viewport-height'], '320px')
    viewport.scale = 1
    viewport.height = 780
    viewport.offsetTop = 0
    viewport.dispatchEvent(new Event('resize'))
    assert.equal(vm.keyboardOpen.value, false)
    assert.equal(vm.hideMainComposer.value, false)
    assert.equal(vm.compactViewport.value, false)

    // Native iOS 26.2 Safari: innerHeight shrinks with visualViewport, but the
    // root layout viewport remains 714px high while the keyboard is visible.
    windowStub.innerHeight = 714
    documentStub.documentElement.clientHeight = 714
    viewport.height = 714
    viewport.dispatchEvent(new Event('resize'))
    assert.equal(vm.keyboardOpen.value, false)
    windowStub.innerHeight = 377
    viewport.height = 377
    viewport.dispatchEvent(new Event('resize'))
    assert.equal(vm.keyboardOpen.value, true, 'equal shrinking inner and visual heights still detect the iOS keyboard')
    assert.equal(vm.hideMainComposer.value, true)
    assert.equal(vm.roomViewportStyle.value['--room-viewport-height'], '377px')
    windowStub.innerHeight = 320
    documentStub.documentElement.clientHeight = 320
    viewport.height = 320
    viewport.dispatchEvent(new Event('resize'))
    assert.equal(vm.keyboardOpen.value, false, 'orientation and browser resizing use the current layout, not a cached portrait height')
    assert.equal(vm.hideMainComposer.value, false)
    windowStub.innerHeight = 714
    documentStub.documentElement.clientHeight = 714
    viewport.height = 714
    viewport.dispatchEvent(new Event('resize'))
    surface.close()
    mounted = false
    viewport.height = 300
    viewport.dispatchEvent(new Event('resize'))
    assert.equal(vm.keyboardOpen.value, false, 'unmounted rooms release viewport listeners')
  } finally {
    if (mounted) surface.close()
    Object.assign(globalThis, originals)
  }
})

test('keyboard thread editing hides the main composer without discarding its draft or staged attachments', () => {
  const source = readFileSync(new URL('../src/pages/Room.vue', import.meta.url), 'utf8')
  assert.match(source, /<Composer\s+v-if="activeTab === 'chat' && isConnected"\s+v-show="!hideMainComposer"/)
  assert.match(source, /<RoomMobileNav\s+v-if="isConnected"\s+v-show="!keyboardOpen"/)
  assert.match(source, /@focusin="syncRoomViewport"/)
  assert.match(source, /watch\(\[activeTab, \(\) => room\.value\?\.identifier\], resetComposerFocus\)/)
})

test('landscape keyboard rotation reveals only the active thread scrollport after the compact layout settles', async () => {
  const { useRoomViewport } = await vite.ssrLoadModule('/src/pages/room/useRoomViewport.ts')
  const originals = { window: globalThis.window, document: globalThis.document }
  const viewport = Object.assign(new EventTarget(), { height: 377, offsetTop: 0, scale: 1 })
  const body = { closest: () => null }
  const calls: ScrollToOptions[] = []
  const frames = new Map<number, FrameRequestCallback>()
  let frameId = 0
  const flushFrame = () => {
    const pending = [...frames]
    frames.clear()
    pending.forEach(([, callback]) => callback(0))
  }
  let bounds = { top: 45, bottom: 377, height: 332 }
  let draft = { top: 250, bottom: 340, height: 90 }
  const scrollport = Object.assign(new EventTarget(), { scrollTop: 919, getBoundingClientRect: () => bounds, scrollTo: (options: ScrollToOptions) => { calls.push(options); scrollport.scrollTop = options.top! } })
  const inputListeners = new Set<string>()
  const addListener = scrollport.addEventListener.bind(scrollport)
  const removeListener = scrollport.removeEventListener.bind(scrollport)
  scrollport.addEventListener = (type, callback, options) => { inputListeners.add(type); addListener(type, callback, options) }
  scrollport.removeEventListener = (type, callback, options) => { inputListeners.delete(type); removeListener(type, callback, options) }
  const composer = { isConnected: true, classList: { contains: () => true }, closest: (selector: string) => selector === '.messages' ? scrollport : null, getBoundingClientRect: () => draft }
  const target = { closest: () => composer }
  const documentStub = { body, activeElement: target as any, documentElement: { clientHeight: 714 } }
  const windowStub = { innerHeight: 377, visualViewport: viewport,
    requestAnimationFrame: (callback: FrameRequestCallback) => { frames.set(++frameId, callback); return frameId },
    cancelAnimationFrame: (id: number) => { frames.delete(id) },
  }
  Object.assign(globalThis, { window: windowStub, document: documentStub })
  const surface = mountSetup({ setup: useRoomViewport }, {})
  let mounted = true
  try {
    await nextTick()
    flushFrame(); flushFrame()
    assert.equal(calls.length, 0, 'an already visible reply does not move')
    windowStub.innerHeight = 402
    documentStub.documentElement.clientHeight = 296
    viewport.height = 102
    viewport.dispatchEvent(new Event('resize'))
    assert.equal(surface.vm.compactComposer.value, true)
    assert.equal(surface.vm.hideMainComposer.value, true)
    assert.equal(calls.length, 0, 'wait for Vue to reclaim the header and status rows')
    bounds = { top: 0, bottom: 102, height: 102 }
    viewport.dispatchEvent(new Event('scroll'))
    await nextTick()
    assert.equal(calls.length, 0, 'Vue nextTick precedes Safari and ResizeObserver scroll adjustments')
    flushFrame()
    assert.equal(calls.length, 0)
    viewport.dispatchEvent(new Event('scroll'))
    assert.equal(frames.size, 1, 'Safari panning preserves the pending frame without adding more')
    scrollport.scrollTop = 905
    draft = { top: -15.21875, bottom: 72.78125, height: 88 }
    flushFrame()
    assert.deepEqual(calls, [{ top: 889.78125, behavior: 'instant' }], 'the final layout frame uses the settled native Safari geometry')
    assert.equal(frames.size, 0, 'reveal is bounded, with no ongoing scroll correction loop')
    assert.equal(inputListeners.size, 0, 'completed reveals release their temporary input listeners')
    draft = { top: 130, bottom: 218, height: 88 }
    viewport.dispatchEvent(new Event('scroll'))
    await nextTick()
    assert.equal(calls.length, 1, 'ordinary viewport panning does not fight manual scrolling')
    viewport.dispatchEvent(new Event('resize'))
    await nextTick()
    flushFrame(); flushFrame()
    assert.deepEqual(calls.at(-1), { top: 1005.78125, behavior: 'instant' }, 'a below-viewport draft is revealed at its bottom edge')

    documentStub.activeElement = body
    viewport.height = 402
    viewport.dispatchEvent(new Event('resize'))
    bounds = { top: 84, bottom: 162, height: 78 }
    draft = { top: -15, bottom: 75, height: 90 }
    await nextTick()
    flushFrame(); flushFrame()
    assert.equal(surface.vm.compactComposer.value, false)
    assert.equal(surface.vm.hideMainComposer.value, false)
    assert.deepEqual(calls.at(-1), { top: 906.78125, behavior: 'instant' }, 'dismissal retains the last thread long enough to restore its reading position')

    documentStub.activeElement = target
    viewport.height = 98
    for (const type of ['wheel', 'touchmove', 'pointerdown', 'keydown']) {
      viewport.dispatchEvent(new Event('resize'))
      await nextTick()
      flushFrame()
      assert.equal(inputListeners.size, 5)
      scrollport.dispatchEvent(new Event(type))
      assert.equal(frames.size, 0, `${type} cancels the queued correction`)
      assert.equal(inputListeners.size, 0, `${type} releases the temporary listeners`)
      flushFrame()
      assert.equal(calls.length, 3, 'manual input keeps control of the message reading position')
    }
    viewport.dispatchEvent(new Event('resize'))
    await nextTick()
    flushFrame()
    viewport.scale = 2
    viewport.dispatchEvent(new Event('resize'))
    assert.equal(frames.size, 0, 'pinch zoom cancels the queued layout frame')
    viewport.scale = 1
    viewport.dispatchEvent(new Event('resize'))
    await nextTick()
    flushFrame()
    surface.vm.resetComposerFocus()
    await nextTick()
    assert.equal(calls.length, 3, 'room or tab changes cancel queued focus reveals')
    assert.equal(surface.vm.compactComposer.value, false)
    viewport.dispatchEvent(new Event('resize'))
    await nextTick()
    flushFrame()
    surface.close()
    mounted = false
    await nextTick()
    assert.equal(calls.length, 3, 'unmount cancels queued focus reveals')
    assert.equal(frames.size, 0)
    assert.equal(inputListeners.size, 0)
  } finally {
    if (mounted) surface.close()
    Object.assign(globalThis, originals)
  }
})

test('opening a recent orphan reply fetches and expands its actual thread root', async () => {
  const Component = (await vite.ssrLoadModule('/src/components/room/MessageList.vue')).default
  const originalFetch = globalThis.fetch
  const paths: string[] = []
  const parent = message('msg_1', 'Original owner')
  const reply = message('msg_2', 'Recent reply', parent.id)
  globalThis.fetch = (async (url: string) => {
    paths.push(url)
    return new Response(JSON.stringify({ root: parent, replies: [reply], has_older: false }), { status: 200 })
  }) as typeof fetch
  const surface = mountSetup(Component, { messages: [reply], roomIdentifier: 'test', searchQuery: '', messagesLoaded: true, hasOlderMessages: false, isLoadingOlderMessages: false })
  try {
    await surface.vm.toggleThread(reply.id)
    assert.deepEqual(paths, ['/rooms/test/messages/msg_1/thread'])
    assert.equal(surface.vm.activeThreadId.value, parent.id)
    assert.deepEqual(surface.vm.timelineMessages.value.map((row: any) => row.id), [parent.id])
    assert.equal(surface.vm.threadRevealId.value, reply.id)
    const images = surface.events.find(([name]) => name === 'threadMessages')?.[1] as any[]
    assert.deepEqual(images.map(row => row.id), [parent.id, reply.id], 'the image viewer receives the fetched owner as well as its replies')
  } finally { surface.close(); globalThis.fetch = originalFetch }
})

test('send completion preserves a newer quote and Escape consumed by suggestions leaves the thread open', async () => {
  const Component = (await vite.ssrLoadModule('/src/components/room/InlineThread.vue')).default
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () => new Response(JSON.stringify({ replies: [], has_older: false }), { status: 200 })) as typeof fetch
  const surface = mountSetup(Component, { parent: message('msg_1', 'Owner'), messages: [], roomIdentifier: 'test', active: true })
  try {
    const quote = message('msg_3', 'New quote', 'msg_1')
    surface.vm.quote.value = quote
    surface.vm.sent('msg_2')
    assert.equal(surface.vm.quote.value.id, quote.id)
    surface.vm.sent(quote.id)
    assert.equal(surface.vm.quote.value, null)
    let touched = false
    surface.vm.onEscape({ defaultPrevented: true, preventDefault() { touched = true }, stopPropagation() { touched = true } })
    assert.equal(touched, false)
    await nextTick()
  } finally { surface.close(); globalThis.fetch = originalFetch }
})

test('incoming messages do not repeat a finished reply reveal', async () => {
  const Component = (await vite.ssrLoadModule('/src/components/room/InlineThread.vue')).default
  const originalFetch = globalThis.fetch
  const originalCSS = globalThis.CSS
  ;(globalThis as any).CSS = { escape: (id: string) => id }
  globalThis.fetch = (async () => new Response(JSON.stringify({ replies: [], has_older: false }), { status: 200 })) as typeof fetch
  const reply = message('msg_2', 'Reply', 'msg_1')
  const surface = mountSetup(Component, { parent: message('msg_1', 'Owner'), messages: [reply], roomIdentifier: 'test', active: true, revealMessageId: null })
  let reveals = 0
  const body = {
    scrollTop: 120, scrollHeight: 1000, clientHeight: 200,
    getBoundingClientRect: () => ({ top: 100 }),
    querySelectorAll: () => [],
    querySelector: () => ({ getBoundingClientRect: () => ({ top: 200 }), classList: { add() {}, remove() {} } }),
    scrollTo: () => { reveals++ },
  }
  try {
    await new Promise(resolve => setImmediate(resolve)); await nextTick()
    surface.vm.body.value = body
    surface.props.revealMessageId = reply.id
    await nextTick(); await nextTick()
    assert.equal(reveals, 1)
    surface.props.messages = [reply, message('msg_3', 'New reply', 'msg_1'), message('msg_4', 'Unrelated room message')]
    await nextTick(); await nextTick()
    assert.equal(reveals, 1, 'new arrivals preserve the user reading position after navigation')
  } finally { surface.close(); globalThis.fetch = originalFetch; (globalThis as any).CSS = originalCSS }
})

for (const returnToOrigin of [false, true]) {
  test(`older backfill ignores a stale response after A→B${returnToOrigin ? '→A' : ''}`, async () => {
    const { createRoomMessageActions } = await vite.ssrLoadModule('/src/composables/room/messageActions.ts')
    const state = await vite.ssrLoadModule('/src/composables/room/state.ts')
    const originalFetch = globalThis.fetch
    let finish!: (response: Response) => void
    globalThis.fetch = (() => new Promise<Response>(resolve => { finish = resolve })) as typeof fetch
    const reset = () => state.resetRoomState({ activityHistoryLoading: false, githubEventsLoading: false, connectionState: 'idle' })
    try {
      reset(); state.room.value = { identifier: 'room-a' }; state.replaceRoomMessages([message('msg_20', 'A')]); state.messagesHasOlder.value = true
      const pending = createRoomMessageActions().loadOlderMessages()
      reset(); state.room.value = { identifier: 'room-b' }
      if (returnToOrigin) { reset(); state.room.value = { identifier: 'room-a' } }
      state.replaceRoomMessages([message('msg_30', 'Current session')]); state.isLoadingOlderMessages.value = true; state.messagesHasOlder.value = true
      finish(new Response(JSON.stringify({ messages: [message('msg_1', 'Stale')], has_older: false }), { status: 200 }))
      assert.equal(await pending, false)
      assert.deepEqual(state.messages.value.map((m: any) => m.id), ['msg_30'])
      assert.equal(state.isLoadingOlderMessages.value, true, 'stale finally must not clear the current request')
      assert.equal(state.messagesHasOlder.value, true)
    } finally { globalThis.fetch = originalFetch; reset() }
  })
}
test('failed older backfill exposes an error and a manual retry can recover', async () => {
  const { createRoomMessageActions } = await vite.ssrLoadModule('/src/composables/room/messageActions.ts')
  const state = await vite.ssrLoadModule('/src/composables/room/state.ts')
  const originalFetch = globalThis.fetch
  try {
    state.room.value = { identifier: 'room-a' }; state.replaceRoomMessages([message('msg_20', 'A')]); state.messagesHasOlder.value = true
    globalThis.fetch = (async () => { throw new Error('offline') }) as typeof fetch
    const actions = createRoomMessageActions()
    assert.equal(await actions.loadOlderMessages(), false)
    assert.ok(state.olderMessagesError.value)
    assert.equal(state.isLoadingOlderMessages.value, false)
    globalThis.fetch = (async () => new Response(JSON.stringify({ messages: [message('msg_1', 'Recovered')], has_older: false }), { status: 200 })) as typeof fetch
    assert.equal(await actions.loadOlderMessages(), true)
    assert.equal(state.olderMessagesError.value, '')
  } finally { globalThis.fetch = originalFetch; state.resetRoomState({ activityHistoryLoading: false, githubEventsLoading: false, connectionState: 'idle' }) }
})

test('bookmark restore recognizes regrouped originals, and a failed page stops automatic requests', async () => {
  const Component = (await vite.ssrLoadModule('/src/components/room/MessageList.vue')).default
  const originalCSS = globalThis.CSS
  ;(globalThis as any).CSS = { escape: (id: string) => id }
  const surface = mountSetup(Component, { messages: [message('msg_20', 'Latest')], roomIdentifier: 'bookmark-room', messagesLoaded: false,
    hasOlderMessages: true, isLoadingOlderMessages: false, olderMessagesError: '', initialScrollPosition: { top: 420, latest: false, anchor: { messageId: 'msg_1', offsetTop: -20 } } })
  let found = false
  const el: any = Object.assign(new EventTarget(), { isConnected: true, clientHeight: 400, scrollHeight: 1200, scrollTop: 0,
    getBoundingClientRect: () => ({ top: 0, bottom: 400 }), querySelectorAll: () => [],
    querySelector: () => found ? { closest: () => ({ getBoundingClientRect: () => ({ top: 400 - el.scrollTop }) }) } : null,
    scrollTo: ({ top, behavior }: any) => { assert.equal(behavior, 'instant'); el.scrollTop = top } })
  try {
    surface.vm.messagesEl.value = el
    surface.props.messagesLoaded = true
    await nextTick(); await nextTick()
    assert.equal(surface.events.filter(([name]) => name === 'loadOlder').length, 1)
    surface.props.isLoadingOlderMessages = true; await nextTick()
    surface.props.isLoadingOlderMessages = false
    await nextTick(); await nextTick(); await nextTick()
    assert.equal(surface.events.filter(([name]) => name === 'loadOlder').length, 2, 'a filtered page must not stall restoration')
    surface.props.isLoadingOlderMessages = true; await nextTick()
    surface.props.olderMessagesError = 'offline'; surface.props.isLoadingOlderMessages = false
    await nextTick(); await nextTick(); await nextTick()
    assert.equal(surface.events.filter(([name]) => name === 'loadOlder').length, 2, 'failed restore must not retry in a loop')
    surface.props.roomIdentifier = 'regrouped-room'; found = true; surface.props.olderMessagesError = ''
    await nextTick(); await nextTick(); await nextTick()
    assert.equal(el.scrollTop, 420, 'resolve the original to its new containing group')
    assert.equal(surface.events.filter(([name]) => name === 'loadOlder').length, 2)
  } finally { surface.close(); globalThis.CSS = originalCSS }
})
