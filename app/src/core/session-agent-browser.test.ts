// @vitest-environment node
// startWebdeckCore registers into a process-wide registry, so it boots once here.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocket } from 'ws'
import { AGENT_TAB_EVENT, AGENT_TAB_METHODS } from '../shared/agent-tabs'
import { agentBrowser } from './agent-browser-port'
import { startWebdeckCore } from './server'
import { coreAuthSubprotocol } from './transports/auth'
import { CoreClient, type WsLike } from './transports/ws-client'
import type { WsServerHandle } from './transports/ws-server'

/**
 * The session-mode navigation guard, from the page's socket to the live policy.
 *
 * The guard's logic was once fine and still never ran, because the core had no
 * handler for the events the page sent it. So this boots the real core and
 * speaks to it as the page does; only the browser behind the page is scripted.
 */

const MAIN = 'main-frame'
let dir: string
let handle: WsServerHandle
let page: CoreClient
let sent: { method: string; params: Record<string, unknown> }[] = []
/** URLs the scripted browser requests, in order, when told to navigate. */
let hops: string[] = []
let failFetchEnable = false

const pause = (requestId: string, url: string, frameId = MAIN): Promise<void> =>
  page.notify(
    AGENT_TAB_EVENT,
    'tab-1',
    'Fetch.requestPaused',
    JSON.stringify({ requestId, frameId, resourceType: 'Document', request: { url } })
  )

const answerTo = async (requestId: string): Promise<string> =>
  vi.waitFor(() => {
    const reply = sent.find((c) => c.params.requestId === requestId)
    if (!reply) throw new Error(`request ${requestId} is still paused`)
    return reply.method
  })

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'webdeck-session-guard-'))
  // Agent mode: hosts nobody allowed are 'confirm', and blocked.test is denied.
  writeFileSync(
    join(dir, 'policy.json'),
    JSON.stringify({
      mode: 'agent',
      custom: { allowedHosts: ['allowed.test'] },
      sites: [{ host: 'blocked.test', decision: 'deny', grantedAt: '2026-01-01T00:00:00Z' }]
    })
  )
  handle = await startWebdeckCore({ userDataDir: dir, port: 0, agentBrowserMode: 'session' })
  page = new CoreClient({
    connect: () =>
      new WebSocket(`ws://127.0.0.1:${handle.port}`, [
        coreAuthSubprotocol(handle.token)
      ]) as unknown as WsLike
  })
  page.serve(AGENT_TAB_METHODS.open, () => 'tab-1')
  page.serve(AGENT_TAB_METHODS.close, () => true)
  page.serve(AGENT_TAB_METHODS.send, async (_tab, method, raw) => {
    const params = JSON.parse(String(raw)) as Record<string, unknown>
    sent.push({ method: String(method), params })
    if (method === 'Fetch.enable' && failFetchEnable) throw new Error('not permitted')
    if (method === 'Page.getFrameTree') {
      return JSON.stringify({ frameTree: { frame: { id: MAIN } } })
    }
    if (method === 'Page.navigate') {
      for (const [i, url] of hops.entries()) {
        await pause(`hop-${i}`, url)
        if ((await answerTo(`hop-${i}`)) === 'Fetch.failRequest') {
          return JSON.stringify({ errorText: 'net::ERR_ABORTED' })
        }
      }
    }
    if (method === 'Runtime.evaluate') {
      return JSON.stringify({ result: { value: { title: 't', url: 'http://allowed.test/' } } })
    }
    return '{}'
  })
  await page.connect()
})

afterAll(async () => {
  page?.close()
  await handle?.close()
  rmSync(dir, { recursive: true, force: true })
})

beforeEach(async () => {
  failFetchEnable = false
  sent = []
  hops = ['http://allowed.test/']
  await agentBrowser().openTab('http://allowed.test/')
  agentBrowser().takeBlockedNavigation('tab-1')
  sent = []
})

describe('session-mode navigation guard', () => {
  it('cancels a page redirecting itself to a blocked site, and reports it once', async () => {
    await pause('r1', 'http://blocked.test/landing')
    expect(await answerTo('r1')).toBe('Fetch.failRequest')
    expect(agentBrowser().takeBlockedNavigation('tab-1')).toBe('http://blocked.test/landing')
    expect(agentBrowser().takeBlockedNavigation('tab-1')).toBeNull()
  })

  it('cancels a server redirect to a blocked site', async () => {
    hops = ['http://allowed.test/out', 'http://blocked.test/']
    await agentBrowser().navigate('tab-1', 'http://allowed.test/out')
    expect(await answerTo('hop-0')).toBe('Fetch.continueRequest')
    expect(agentBrowser().takeBlockedNavigation('tab-1')).toBe('http://blocked.test/')
  })

  it('is on before the first request of a newly opened tab', async () => {
    hops = ['http://allowed.test/out', 'http://blocked.test/']
    await agentBrowser().openTab('http://allowed.test/out')
    const order = sent.map((c) => c.method)
    expect(order.indexOf('Fetch.enable')).toBeGreaterThanOrEqual(0)
    expect(order.indexOf('Fetch.enable')).toBeLessThan(order.indexOf('Page.navigate'))
    expect(agentBrowser().takeBlockedNavigation('tab-1')).toBe('http://blocked.test/')
  })

  it('lets an allowed site through', async () => {
    await pause('r2', 'http://allowed.test/next')
    expect(await answerTo('r2')).toBe('Fetch.continueRequest')
    expect(agentBrowser().takeBlockedNavigation('tab-1')).toBeNull()
  })

  it('follows a site the user approved to its www address, but no further', async () => {
    hops = ['http://asked.test/', 'https://www.asked.test/', 'http://elsewhere.test/']
    await agentBrowser().navigate('tab-1', 'http://asked.test/')
    expect(await answerTo('hop-1')).toBe('Fetch.continueRequest')
    expect(agentBrowser().takeBlockedNavigation('tab-1')).toBe('http://elsewhere.test/')
  })

  it('blocks a denied embed without reporting a navigation, and leaves other embeds alone', async () => {
    await pause('f1', 'http://blocked.test/frame', 'child')
    await pause('f2', 'http://elsewhere.test/frame', 'child')
    expect(await answerTo('f1')).toBe('Fetch.failRequest')
    expect(await answerTo('f2')).toBe('Fetch.continueRequest')
    expect(agentBrowser().takeBlockedNavigation('tab-1')).toBeNull()
  })

  it('leaves a blocked page that was reached without a request it could pause', async () => {
    await page.notify(
      AGENT_TAB_EVENT,
      'tab-1',
      'Page.frameNavigated',
      JSON.stringify({ frame: { id: MAIN, url: 'http://blocked.test/' } })
    )
    await vi.waitFor(() =>
      expect(sent).toContainEqual({ method: 'Page.navigate', params: { url: 'about:blank' } })
    )
    expect(agentBrowser().takeBlockedNavigation('tab-1')).toBe('http://blocked.test/')
  })

  it('refuses to open a tab it cannot guard', async () => {
    failFetchEnable = true
    await expect(agentBrowser().openTab('http://allowed.test/')).rejects.toThrow(/guard/)
    expect(sent.some((c) => c.method === 'Page.navigate')).toBe(false)
  })

  it('feeds Agent Vision from the same events', async () => {
    const event = (method: string, params: unknown): Promise<void> =>
      page.notify(AGENT_TAB_EVENT, 'tab-1', method, JSON.stringify(params))
    await event('Network.requestWillBeSent', { requestId: 'v', request: { url: 'http://x/boom' } })
    await event('Network.loadingFailed', { requestId: 'v', errorText: 'net::ERR_FAILED' })
    await vi.waitFor(() => expect(agentBrowser().visionHasProblems('tab-1')).toBe(true))
  })
})
