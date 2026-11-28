const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

describe('website login signals in the isolated guest preload', () => {
  let handlers, ipc, form, password, username;
  function load(isMainFrame = true) {
    const documentProxy = {
      readyState: 'loading',
      querySelectorAll: document.querySelectorAll.bind(document),
      addEventListener: (event, listener) => { (handlers[event] ||= []).push(listener); }
    };
    const window = {location: new URL('https://example.com/login'), scrollY: 0, addEventListener: jest.fn()};
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../../guest-preload.js'), 'utf8'), {
      document: documentProxy, window, process: {isMainFrame}, URL, WeakSet, Date,
      setTimeout, clearTimeout, require: () => ({ipcRenderer: ipc})
    });
    return window;
  }
  const fire = (type, event) => {for (const handler of handlers[type] || []) handler(event);};
  beforeEach(() => {
    jest.useFakeTimers();
    handlers = {}; ipc = {send: jest.fn(), sendToHost: jest.fn()};
    document.body.innerHTML = '<form><input name="username" autocomplete="username"><input type="password" autocomplete="current-password"><button>Sign in</button></form>';
    form = document.querySelector('form'); password = document.querySelector('[type=password]'); username = document.querySelector('[name=username]');
    jest.spyOn(HTMLInputElement.prototype, 'getClientRects').mockReturnValue([{}]);
    username.value = 'alice'; password.value = 'website-secret';
  });
  afterEach(() => {jest.clearAllTimers(); jest.useRealTimers(); jest.restoreAllMocks();});
  test('captures a user-entered submitted password without exposing an API to the page or host messages', () => {
    const window = load();
    fire('input', {isTrusted: true, target: password});
    fire('submit', {isTrusted: true, target: form});
    expect(ipc.send).toHaveBeenCalledWith('password-login-submitted', {origin: 'https://example.com', username: 'alice', password: 'website-secret'});
    expect(JSON.stringify(ipc.sendToHost.mock.calls)).not.toContain('website-secret');
    expect(window.electronAPI).toBeUndefined();
  });
  test('does not offer saving after programmatic autofill or synthetic website events', () => {
    load();
    fire('input', {isTrusted: false, target: password});
    fire('submit', {isTrusted: true, target: form});
    expect(ipc.send).not.toHaveBeenCalledWith('password-login-submitted', expect.anything());
    fire('input', {isTrusted: true, target: password});
    fire('submit', {isTrusted: false, target: form});
    expect(ipc.send).not.toHaveBeenCalledWith('password-login-submitted', expect.anything());
  });
  test('offers saved accounts using only the current origin, without sending entered passwords', () => {
    load(); fire('focusin', {isTrusted: true, target: password});
    expect(ipc.send).toHaveBeenCalledWith('password-login-available', {origin: 'https://example.com'});
    expect(JSON.stringify(ipc.send.mock.calls)).not.toContain('website-secret');
  });
  test('does not capture passwords in embedded frames', () => {
    load(false); fire('input', {isTrusted: true, target: password}); fire('submit', {isTrusted: true, target: form});
    expect(ipc.send).not.toHaveBeenCalled();
  });
  test('deduplicates the same click and submit while leaving Show password buttons alone', () => {
    load(); fire('input', {isTrusted: true, target: password});
    fire('submit', {isTrusted: true, target: form}); fire('submit', {isTrusted: true, target: form});
    expect(ipc.send.mock.calls.filter(([channel]) => channel === 'password-login-submitted')).toHaveLength(1);
  });
  test('captures retargeted input and login clicks through nested web-component shadow roots', () => {
    document.body.innerHTML = '<login-dialog></login-dialog>';
    const host = document.querySelector('login-dialog');
    const shadow = host.attachShadow({mode: 'open'});
    shadow.innerHTML = '<form><login-fields></login-fields><button type="button">Log in</button></form>';
    const fields = shadow.querySelector('login-fields').attachShadow({mode: 'open'});
    fields.innerHTML = '<input autocomplete="username"><input type="password" autocomplete="current-password">';
    const user = fields.querySelector('input'); user.value = 'shadow-user';
    const secret = fields.querySelector('[type=password]'); secret.value = 'shadow-secret';
    load();
    fire('input', {isTrusted: true, target: host, composedPath: () => [secret, fields, host, document]});
    fire('focusin', {isTrusted: true, target: host, composedPath: () => [secret, fields, host, document]});
    expect(ipc.send).toHaveBeenCalledWith('password-login-available', {origin: 'https://example.com'});
    fire('click', {isTrusted: true, button: 0, target: host, composedPath: () => [shadow.querySelector('button'), shadow, host, document]});
    expect(ipc.send).toHaveBeenCalledWith('password-login-submitted', {origin: 'https://example.com', username: 'shadow-user', password: 'shadow-secret'});
  });
  test('captures a trusted Enter in a password field for JavaScript login forms', () => {
    load(); fire('input', {isTrusted: true, target: password});
    fire('keydown', {isTrusted: false, key: 'Enter', target: password});
    expect(ipc.send).not.toHaveBeenCalled();
    fire('keydown', {isTrusted: true, key: 'Enter', target: password});
    expect(ipc.send).toHaveBeenCalledWith('password-login-submitted', expect.objectContaining({username: 'alice'}));
  });
  test('offers saving when Show password changes a login field to text before typing', () => {
    load(); password.type = 'text';
    fire('input', {isTrusted: true, target: password});
    fire('submit', {isTrusted: true, target: form});
    expect(ipc.send).toHaveBeenCalledWith('password-login-submitted', {origin: 'https://example.com', username: 'alice', password: 'website-secret'});
  });
  test('offers saving when Show password is enabled after typing', () => {
    load(); fire('input', {isTrusted: true, target: password}); password.type = 'text';
    fire('submit', {isTrusted: true, target: form});
    expect(ipc.send).toHaveBeenCalledWith('password-login-submitted', expect.objectContaining({username: 'alice', password: 'website-secret'}));
  });
});
