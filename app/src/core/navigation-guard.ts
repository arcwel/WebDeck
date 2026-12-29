/**
 * Keeps an agent's tab off sites the policy does not allow.
 *
 * The gate approves the URL the agent ASKED for. Servers redirect and pages
 * navigate themselves, so this has the browser hold every document request,
 * each redirect hop included, until the live policy has answered. A refused
 * request is never sent.
 *
 * Shared by both agent browsers, which differ only in how they reach the tab.
 */

/** Send one DevTools command to the guarded tab. */
export type SendCommand = <T>(method: string, params?: Record<string, unknown>) => Promise<T>

export interface NavigationGuardOptions {
  send: SendCommand
  decide: (kind: string, detail: string) => 'allow' | 'confirm' | 'deny'
  audit: (entry: { event: string; kind: string; detail: string; decision: string }) => void
}

export interface NavigationGuard {
  /** Start holding requests. Rejects when the tab cannot be guarded. */
  install(): Promise<void>
  /** Feed every protocol event from the tab in here. */
  onEvent(method: string, params: unknown): void
  /** Go to a URL the policy gate approved. False when the load was cancelled. */
  navigate(url: string): Promise<boolean>
  /** How many navigations have been refused, to notice one mid-load. */
  readonly refusals: number
  /** The last destination refused, once. */
  takeBlocked(): string | null
}

interface PausedRequest {
  requestId?: string
  frameId?: string
  request?: { url?: string }
}

/** A URL's host without a leading "www.", or null when it has none. */
function siteOf(url: string): string | null {
  try {
    return new URL(url).hostname.replace(/^www\./, '') || null
  } catch {
    return null
  }
}

export function navigationGuard({ send, decide, audit }: NavigationGuardOptions): NavigationGuard {
  /** The tab's top frame, to tell a navigation from an embed. */
  let mainFrame: string | null = null
  /** The site a requested navigation was approved for, while it is in flight. */
  let approvedSite: string | null = null
  let blocked: string | null = null
  let refusals = 0

  function refuse(url: string, isMainFrame: boolean): void {
    if (isMainFrame) {
      blocked = url
      refusals++
    }
    audit({ event: 'action', kind: 'browser_navigate', detail: url, decision: 'deny' })
  }

  /**
   * A hop that would need the user's consent is refused, because this runs
   * inside the navigation and cannot prompt. Two cases are not refused: the
   * site the user just approved (http → https, bare → www), and embeds, which
   * are part of a page they already allowed. An explicit deny beats both.
   */
  function mayLoad(url: string, isMainFrame: boolean): boolean {
    const decision = decide('browser_navigate', url)
    if (decision !== 'confirm') return decision === 'allow'
    if (!isMainFrame) return true
    const site = siteOf(url)
    return site !== null && site === approvedSite
  }

  function onRequestPaused({ requestId, frameId, request }: PausedRequest): void {
    if (!requestId) return
    const url = request?.url ?? ''
    const isMainFrame = frameId === mainFrame
    if (mayLoad(url, isMainFrame)) {
      void send('Fetch.continueRequest', { requestId }).catch(() => {})
      return
    }
    refuse(url, isMainFrame)
    // Aborted, not BlockedByClient: the tab stays on the page it was on instead
    // of committing an error page over it.
    void send('Fetch.failRequest', { requestId, errorReason: 'Aborted' }).catch(() => {})
  }

  /**
   * Backstop: a page can arrive without a request to hold (a prerender being
   * activated). Leave a denied site as soon as it shows up.
   */
  function onFrameNavigated(frame: { id?: string; url?: string }): void {
    if (!frame.url || frame.id !== mainFrame || !/^https?:/i.test(frame.url)) return
    if (decide('browser_navigate', frame.url) !== 'deny') return
    refuse(frame.url, true)
    void send('Page.navigate', { url: 'about:blank' }).catch(() => {})
  }

  return {
    get refusals() {
      return refusals
    },
    async install(): Promise<void> {
      const tree = await send<{ frameTree?: { frame?: { id?: string } } }>('Page.getFrameTree')
      mainFrame = tree.frameTree?.frame?.id ?? null
      if (!mainFrame) throw new Error('the browser did not identify the tab')
      await send('Fetch.enable', {
        patterns: [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' }]
      })
    },
    onEvent(method: string, params: unknown): void {
      if (method === 'Fetch.requestPaused') onRequestPaused((params ?? {}) as PausedRequest)
      if (method === 'Page.frameNavigated') {
        onFrameNavigated((params as { frame?: { id?: string; url?: string } })?.frame ?? {})
      }
    },
    async navigate(url: string): Promise<boolean> {
      approvedSite = siteOf(url)
      try {
        const result = await send<{ errorText?: string }>('Page.navigate', { url })
        return result.errorText !== 'net::ERR_ABORTED'
      } finally {
        approvedSite = null
      }
    },
    takeBlocked(): string | null {
      const url = blocked
      blocked = null
      return url
    }
  }
}
