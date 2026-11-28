// Isolated page interactions only. No Electron API is exposed to remote pages.
const { ipcRenderer } = require('electron');

  const getAnchorFromEvent = (event) => {
    const eventPath = typeof event.composedPath === 'function' ? event.composedPath() : [];
    const pathAnchor = eventPath.find((node) => node && node.tagName === 'A' && node.href);

    if (pathAnchor) {
      return pathAnchor;
    }

    return event.target && typeof event.target.closest === 'function'
      ? event.target.closest('a[href]')
      : null;
  };

  document.addEventListener('click', (event) => {
    // Ctrl-click is requested; Cmd-click supplies the same expected new-tab
    // behaviour on macOS. Only primary-button link activation is intercepted.
    if (!event.isTrusted || event.defaultPrevented || event.button !== 0 || (!event.ctrlKey && !event.metaKey)) {
      return;
    }

    const anchor = getAnchorFromEvent(event);
    const url = anchor && anchor.href;
    try {
      if (!['http:', 'https:'].includes(new URL(url).protocol)) return;
    } catch { return; }

    event.preventDefault();
    event.stopImmediatePropagation();
    ipcRenderer.sendToHost('open-in-new-tab', { url, timestamp: Date.now() });
  }, true);

// Reading-mode notifications stay in the isolated preload, rather than giving
// website scripts a generic IPC sender.
let lastScrollY = window.scrollY;
let scrollTimer;
window.addEventListener('scroll', () => {
  clearTimeout(scrollTimer);
  scrollTimer = setTimeout(() => {
    const current = window.scrollY;
    if (current > lastScrollY + 10) ipcRenderer.sendToHost('webview-scrolled-down');
    lastScrollY = current;
  }, 100);
}, {passive: true});
document.addEventListener('click', event => {
  if (event.isTrusted) ipcRenderer.sendToHost('webview-clicked');
}, true);

// Password-manager signals go directly to main, never through the generic
// renderer/LLM guest-message dispatcher. Programmatic input is not a user entry.
if (process.isMainFrame && ['http:', 'https:'].includes(window.location.protocol)) {
  const editedPasswords = new WeakSet();
  let lastOffer = '', lastOfferAt = 0, lastAvailabilityAt = 0;
  const visiblePassword = input => input?.tagName === 'INPUT'
    && (input.type === 'password' || (input.type === 'text' && /(?:^|\s)(?:current|new)-password(?:\s|$)/i.test(input.autocomplete)))
    && !input.disabled && input.getClientRects().length > 0;
  const eventNodes = event => typeof event.composedPath === 'function' ? event.composedPath() : [event.target];
  const queryDeep = (root, selector) => {
    const found = [...root.querySelectorAll(selector)];
    for (const node of root.querySelectorAll('*')) if (node.shadowRoot) found.push(...queryDeep(node.shadowRoot, selector));
    return found;
  };
  const rootFor = input => {
    let node = input;
    while (node) {
      const form = node.form || node.closest?.('form, [role="form"]');
      if (form) return form;
      node = node.getRootNode?.().host;
    }
    return document;
  };
  const offer = root => {
    if (!root?.querySelectorAll) return;
    const passwords = queryDeep(root, 'input').filter(input => visiblePassword(input) && input.value && editedPasswords.has(input));
    const fresh = passwords.filter(input => input.autocomplete.toLowerCase().split(/\s+/).includes('new-password'));
    const candidates = fresh.length ? fresh : passwords;
    if (!candidates.length || candidates.some(input => input.value !== candidates[0].value)) return;
    const input = candidates[0];
    const users = queryDeep(root, 'input').filter(field => !visiblePassword(field) && !field.disabled && field.getClientRects().length > 0 && ['text', 'email', 'tel'].includes(field.type));
    const username = users.find(field => field.autocomplete.split(/\s+/).includes('username'))
      || users.find(field => field.type === 'email') || users.find(field => /user|email|login/i.test(field.name + ' ' + field.id)) || (users.length === 1 ? users[0] : null);
    const user = username?.value || '';
    if (user.length > 512 || input.value.length > 4096) return;
    // The deduplication key is transient and remains in this isolated preload.
    const key = user + '\0' + input.value;
    if (key === lastOffer && Date.now() - lastOfferAt < 3000) return;
    lastOffer = key; lastOfferAt = Date.now();
    ipcRenderer.send('password-login-submitted', {origin: window.location.origin, username: user, password: input.value});
    setTimeout(() => {lastOffer = '';}, 3000);
  };
  const available = (force = false) => {
    if (force !== true && Date.now() - lastAvailabilityAt < 1500) return;
    // Large component pages can mutate constantly even without a login form.
    // Throttle those scans too; focusing a field still checks immediately.
    lastAvailabilityAt = Date.now();
    if (!queryDeep(document, 'input[type="password"]').some(input => visiblePassword(input) && !input.autocomplete.split(/\s+/).includes('new-password'))) return;
    ipcRenderer.send('password-login-available', {origin: window.location.origin});
  };
  document.addEventListener('input', event => {
    const input = eventNodes(event).find(visiblePassword);
    if (event.isTrusted && input) editedPasswords.add(input);
  }, true);
  document.addEventListener('submit', event => {
    if (event.isTrusted) offer(event.target);
  }, true);
  document.addEventListener('click', event => {
    if (!event.isTrusted || event.button !== 0) return;
    const button = eventNodes(event).map(node => node?.closest?.('button, input[type="submit"], [role="button"]')).find(Boolean);
    if (!button) return;
    if (button.type === 'submit' || /sign\s*in|log\s*in|continue|register|create\s*account/i.test(button.textContent || button.value || '')) {
      offer(rootFor(button));
    }
  }, true);
  document.addEventListener('keydown', event => {
    if (event.isTrusted && event.key === 'Enter') {
      const input = eventNodes(event).find(visiblePassword);
      if (input) offer(rootFor(input));
    }
  }, true);
  document.addEventListener('focusin', event => {if (event.isTrusted && eventNodes(event).some(node => node?.tagName === 'INPUT')) available(true);}, true);
  if (typeof document.querySelectorAll === 'function') {
    document.addEventListener('DOMContentLoaded', available, {once: true});
    if (document.readyState !== 'loading') available();
    if (typeof MutationObserver === 'function') {
      let timer;
      new MutationObserver(() => {clearTimeout(timer); timer = setTimeout(available, 250);})
        .observe(document, {childList: true, subtree: true});
    }
  }
}
