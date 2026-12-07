'use strict';

/**
 * Pure link helpers (no vscode dependency) so they can be tested with node.
 *
 * Workbench chat links use:
 *   agent-host-session://<provider>/<session id>?chat=<encoded chat uri>
 */
function buildDeepLink(sessionUri, chatUri) {
  if (!sessionUri || typeof sessionUri !== 'string') {
    return undefined;
  }
  const separator = sessionUri.indexOf(':');
  if (separator <= 0) {
    return undefined;
  }
  const provider = sessionUri.slice(0, separator);
  const rest = sessionUri.slice(separator + 1).replace(/^\/+/, '');
  if (!provider || !rest) {
    return undefined;
  }
  const base = `agent-host-session://${provider}/${rest}`;
  return chatUri ? `${base}?chat=${encodeURIComponent(chatUri)}` : base;
}

module.exports = { buildDeepLink };
