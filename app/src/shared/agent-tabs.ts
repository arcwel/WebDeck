/**
 * The messages between the core and the chrome://webdeck page that let the
 * agent drive the user's own tabs. Declared once, because the two ends have
 * drifted before: the page sent events under a name the core never handled, and
 * the navigation guard silently did nothing.
 */

/** Methods the core invokes on the page. */
export const AGENT_TAB_METHODS = {
  open: 'agent-tabs:open',
  send: 'agent-tabs:send',
  close: 'agent-tabs:close'
} as const

/** Protocol events the page forwards to the core: (tabId, method, paramsJson). */
export const AGENT_TAB_EVENT = 'agent-tabs:event'
