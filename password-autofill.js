// Serialized into an isolated world in the selected guest. Recheck the origin
// in that document so a navigation cannot redirect credentials elsewhere.
function fillLoginForm({origin, username, password}) {
  if (location.origin !== origin) throw new Error('The page changed. Open the saved website before filling this login.');
  const visible = input => !input.disabled && !input.readOnly && input.getClientRects().length > 0
    && input.getBoundingClientRect().width > 0 && input.getBoundingClientRect().height > 0
    && getComputedStyle(input).visibility !== 'hidden' && getComputedStyle(input).display !== 'none' && getComputedStyle(input).opacity !== '0';
  const autocomplete = input => input.autocomplete.toLowerCase().split(/\s+/);
  const queryDeep = (root, selector) => {
    const found = [...root.querySelectorAll(selector)];
    for (const node of root.querySelectorAll('*')) if (node.shadowRoot) found.push(...queryDeep(node.shadowRoot, selector));
    return found;
  };
  const passwords = queryDeep(document, 'input[type="password"]').filter(input => visible(input)
    && !autocomplete(input).includes('new-password'));
  const current = passwords.filter(input => autocomplete(input).includes('current-password'));
  const candidates = current.length ? current : passwords;
  if (candidates.length !== 1) throw new Error(candidates.length ? 'More than one login form is visible. Open a single login form first.' : 'No visible login password field was found on this page.');
  const passwordField = candidates[0];
  let node = passwordField, root = document;
  while (node) {
    const form = node.form || node.closest?.('form, [role="form"]');
    if (form) {root = form; break;}
    node = node.getRootNode?.().host;
  }
  const inputs = queryDeep(root, 'input').filter(input => visible(input)
    && ['text', 'email', 'tel'].includes(input.type) && !autocomplete(input).includes('one-time-code'));
  const usernameField = inputs.find(input => autocomplete(input).includes('username'))
    || inputs.find(input => input.type === 'email' || autocomplete(input).includes('email'))
    || inputs.find(input => /user|email|login/i.test(input.name + ' ' + input.id))
    || (inputs.length === 1 ? inputs[0] : null);
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  const fill = (input, value) => {
    if (location.origin !== origin || !input.isConnected) throw new Error('The login page changed while filling. Try again.');
    setter.call(input, value);
    input.dispatchEvent(new Event('input', {bubbles: true, composed: true}));
    input.dispatchEvent(new Event('change', {bubbles: true, composed: true}));
  };
  if (usernameField) fill(usernameField, username);
  fill(passwordField, password);
  // Never click a sign-in button or submit the form.
  return {filled: true, usernameFilled: !!usernameField};
}
module.exports = {fillLoginForm};
