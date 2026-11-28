const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');
const {_electron: electron} = require('playwright');

test('password storage supports encrypted persistence, explicit reveal/copy, editing and autofill', {timeout: 90000}, async () => {
  const root = path.resolve(__dirname, '../..');
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-password-e2e-'));
  const key = crypto.randomBytes(32).toString('hex');
  const apps = [];
  const server = http.createServer((request, response) => {
    response.writeHead(200, {'Content-Type': 'text/html'});
    if (request.url === '/shadow-login') {
      response.end(`<login-dialog></login-dialog><script>
        const outer=document.querySelector('login-dialog').attachShadow({mode:'open'});
        outer.innerHTML='<form><login-fields></login-fields><button>Log in</button></form>';
        const inner=outer.querySelector('login-fields').attachShadow({mode:'open'});
        inner.innerHTML='<input name="username" autocomplete="username"><input type="password" autocomplete="current-password">';
        window.submitCount=0;outer.querySelector('form').addEventListener('submit',e=>{e.preventDefault();window.submitCount++});
      </script>`);
      return;
    }
    response.end('<form><input name="username" autocomplete="username"><input name="password" type="password" autocomplete="current-password"><button>Sign in</button></form><script>window.submitCount=0;document.querySelector("form").addEventListener("submit",event=>{event.preventDefault();window.submitCount++})</script>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const loginUrl = `http://127.0.0.1:${server.address().port}/login`;
  async function launch() {
    await fs.writeFile(path.join(directory, 'update-check-state.json'), JSON.stringify({lastAttempt: Date.now(), dismissed: [], cached: null}));
    const app = await electron.launch({args: [root], cwd: root,
      env: {...process.env, ORBIT_USER_DATA_DIR: directory, OPENCODE_TERMINAL_ENABLED: 'false'}});
    apps.push(app);
    const page = await app.firstWindow();
    await page.waitForFunction(() => window.workspacePanel?.ready && window.passwordPanel && !document.getElementById('controls').inert);
    await app.evaluate(({app, BrowserWindow}) => {app.focus({steal: true}); BrowserWindow.getAllWindows()[0].focus();});
    // Use an encrypted test provider to keep desktop tests independent of real
    // Keychain permission dialogs. The production OS-provider boundary is tested
    // separately; no test switch or fake provider is shipped in application code.
    await app.evaluate(({app, dialog}, keyHex) => {
      const load = process.getBuiltinModule('node:module').createRequire(app.getAppPath() + '/main.js');
      const crypto = load('node:crypto'), Buffer = load('node:buffer').Buffer;
      const key = Buffer.from(keyHex, 'hex');
      const fixture = {
        isAsyncEncryptionAvailable: async () => true,
        encryptStringAsync: async value => {
          const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
          const body = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
          return Buffer.concat([iv, cipher.getAuthTag(), body]);
        },
        decryptStringAsync: async bytes => {
          const decipher = crypto.createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
          decipher.setAuthTag(bytes.subarray(12, 28));
          return {result: Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8'), shouldReEncrypt: false};
        }
      };
      const prototype = load('./password-vault').PasswordVault.prototype;
      const check = prototype.ensureEncryption;
      const copied = {value: ''};
      globalThis.vaultTestClipboard = copied;
      prototype.ensureEncryption = async function () {
        this.secureStorage = fixture;
        this.clipboard = {writeText: value => {copied.value = value;}, readText: () => copied.value, clear: () => {copied.value = '';}};
        return check.call(this);
      };
      dialog.showMessageBox = async () => ({response: 1});
    }, key);
    return {app, page};
  }
  async function open(page) {
    const owner = apps.find(app => app.context().pages().includes(page));
    if (owner) await owner.evaluate(({app, BrowserWindow}) => {app.focus({steal: true}); BrowserWindow.getAllWindows()[0].focus();});
    await page.bringToFront();
    await page.locator('#toolbar-more-menu summary').click();
    await page.locator('#passwords-btn').click();
    await page.locator('#password-vault-dialog').waitFor({state: 'visible'});
    await page.waitForFunction(() => document.getElementById('password-vault-status').textContent !== 'Opening secure storage…');
  }
  try {
    let first = await launch();
    await open(first.page);
    await first.page.locator('#password-vault-website').fill('https://example.com/login');
    await first.page.locator('#password-vault-username').fill('test-user');
    await first.page.locator('#password-vault-password').fill('private-test-password-42');
    await first.page.locator('#password-vault-save').click();
    await first.page.waitForFunction(() => document.getElementById('password-vault-status').textContent.includes('saved securely'));
    assert.equal(await first.page.locator('.vault-login').count(), 1);
    assert.equal(await first.page.locator('.vault-revealed-password').count(), 0);
    await fs.mkdir(path.join(root, 'output/playwright'), {recursive: true});
    await first.page.screenshot({path: path.join(root, 'output/playwright/password-vault.png')});
    const encrypted = await fs.readFile(path.join(directory, 'password-vault.json'), 'utf8');
    for (const value of ['example.com', 'test-user', 'private-test-password-42']) assert.ok(!encrypted.includes(value));
    const metadata = await first.page.evaluate(() => window.electronAPI.invoke('password-vault-list'));
    assert.ok(!JSON.stringify(metadata).includes('private-test-password-42'));
    await first.page.getByRole('button', {name: 'Show', exact: true}).click();
    await first.page.locator('.vault-revealed-password').waitFor();
    assert.equal(await first.page.locator('.vault-revealed-password').inputValue(), 'private-test-password-42');
    await first.page.getByRole('button', {name: 'Copy', exact: true}).click();
    await first.page.waitForFunction(() => document.getElementById('password-vault-status').textContent.startsWith('Password copied'));
    assert.equal(await first.app.evaluate(() => globalThis.vaultTestClipboard.value), 'private-test-password-42');
    await first.page.locator('#password-vault-close').click();
    assert.equal(await first.page.locator('.vault-revealed-password').count(), 0);
    assert.equal(await first.page.locator('#password-vault-password').inputValue(), '');
    await first.app.close(); apps.splice(apps.indexOf(first.app), 1);
    first = await launch(); await open(first.page);
    assert.match(await first.page.locator('.vault-login').textContent(), /test-user/);
    await first.page.getByRole('button', {name: 'Edit', exact: true}).click();
    await first.page.locator('#password-vault-username').fill('updated-user');
    await first.page.locator('#password-vault-save').click();
    await first.page.waitForFunction(() => document.getElementById('password-vault-status').textContent.includes('saved securely'));
    await first.page.getByRole('button', {name: 'Show', exact: true}).click();
    await first.page.locator('.vault-revealed-password').waitFor();
    assert.equal(await first.page.locator('.vault-revealed-password').inputValue(), 'private-test-password-42');
    await first.page.locator('#password-vault-search').fill('no such website');
    assert.equal(await first.page.locator('.vault-login').count(), 0);
    await first.page.locator('#password-vault-search').fill('');
    await first.page.getByRole('button', {name: 'Delete', exact: true}).click();
    await first.page.waitForFunction(() => document.getElementById('password-vault-status').textContent === 'Login deleted.');
    assert.equal(await first.page.locator('.vault-login').count(), 0);
    await first.page.locator('#password-vault-close').click();
    const autofill = await first.page.evaluate(url => window.electronAPI.invoke('password-vault-save', {
      website: url, username: 'autofill-user', password: 'autofill-secret'
    }), loginUrl);
    await first.page.evaluate(url => window.tabManager.createTab(url), loginUrl);
    await first.page.waitForFunction(async () => {
      try {return await window.tabManager.getActiveWebview().executeJavaScript('!!document.querySelector("input[type=password]")');} catch {return false;}
    });
    await open(first.page);
    await first.page.getByRole('button', {name: 'Fill page', exact: true}).click();
    await first.page.locator('#password-vault-dialog').waitFor({state: 'hidden'});
    assert.deepEqual(await first.page.evaluate(() => window.tabManager.getActiveWebview().executeJavaScript('[document.querySelector("[name=username]").value==="autofill-user", document.querySelector("[type=password]").value==="autofill-secret", window.submitCount]')), [true, true, 0]);
    // Navigation to another origin cannot redirect saved credentials there.
    await first.page.evaluate(url => window.tabManager.createTab(url), loginUrl.replace('127.0.0.1', 'localhost'));
    await first.page.waitForFunction(async () => {
      try {return await window.tabManager.getActiveWebview().executeJavaScript('!!document.querySelector("input[type=password]")');} catch {return false;}
    });
    const rejected = await first.page.evaluate(async id => {
      try {await window.electronAPI.invoke('password-vault-fill', {id, webContentsId: window.tabManager.getActiveWebview().getWebContentsId()}); return '';}
      catch (error) {return error.message;}
    }, autofill.id);
    assert.match(rejected, /different website/);
    assert.equal(await first.page.evaluate(() => window.tabManager.getActiveWebview().executeJavaScript('document.querySelector("[type=password]").value')), '');
    const findGuest = `(function find(selector,root=document){const match=root.querySelector(selector);if(match)return match;for(const node of root.querySelectorAll('*'))if(node.shadowRoot){const match=find(selector,node.shadowRoot);if(match)return match;}})`;
    async function enterInGuest(selector, text) {
      await first.page.evaluate(({selector, find}) => window.tabManager.getActiveWebview().executeJavaScript(`(()=>{const input=${find}(${JSON.stringify(selector)});input.value='';input.focus()})()`), {selector, find: findGuest});
      const id = await first.page.evaluate(() => window.tabManager.getActiveWebview().getWebContentsId());
      await first.app.evaluate(async ({app, BrowserWindow, webContents}, {id, text}) => {
        const guest = webContents.fromId(id);
        app.focus({steal: true}); BrowserWindow.fromWebContents(guest.hostWebContents).focus(); guest.focus();
        await guest.insertText(text);
      }, {id, text});
    }
    async function submitInGuest() {
      const target = await first.page.evaluate(async find => {
        const view = window.tabManager.getActiveWebview();
        const point = await view.executeJavaScript(`(()=>{const r=${find}("form button").getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()`);
        return {id: view.getWebContentsId(), ...point};
      }, findGuest);
      await first.app.evaluate(({webContents}, target) => {
        const guest = webContents.fromId(target.id); guest.focus();
        guest.sendInputEvent({type: 'mouseDown', x: target.x, y: target.y, button: 'left', clickCount: 1});
        guest.sendInputEvent({type: 'mouseUp', x: target.x, y: target.y, button: 'left', clickCount: 1});
      }, target);
    }
    const captureOrigin = new URL(loginUrl.replace('127.0.0.1', 'localhost')).origin;
    await enterInGuest('[name=username]', 'captured-user');
    await enterInGuest('[type=password]', 'do-not-save-secret');
    await submitInGuest();
    await first.page.locator('#password-login-bar').waitFor({state: 'visible'});
    assert.equal(await first.page.locator('#password-login-title').textContent(), 'Save this password?');
    assert.equal(await first.page.locator('#password-login-fill').isVisible(), false);
    assert.ok(!(await first.page.locator('#password-login-bar').textContent()).includes('do-not-save-secret'));
    await first.page.locator('#password-login-dismiss').click();
    assert.equal((await first.page.evaluate(() => window.electronAPI.invoke('password-vault-list'))).filter(login => login.website === captureOrigin).length, 0);
    await enterInGuest('[type=password]', 'approved-secret');
    await submitInGuest();
    await first.page.locator('#password-login-bar').waitFor({state: 'visible'});
    await first.page.locator('#password-login-save').click();
    await first.page.locator('#password-login-bar').waitFor({state: 'hidden'});
    const captured = (await first.page.evaluate(() => window.electronAPI.invoke('password-vault-list'))).filter(login => login.website === captureOrigin);
    assert.equal(captured.length, 1); assert.equal(captured[0].username, 'captured-user');
    assert.ok(!(await fs.readFile(path.join(directory, 'password-vault.json'), 'utf8')).includes('approved-secret'));
    await first.page.evaluate(url => window.tabManager.createTab(url), loginUrl.replace('127.0.0.1', 'localhost'));
    await first.page.locator('#password-login-bar').waitFor({state: 'visible'});
    assert.equal(await first.page.locator('#password-login-title').textContent(), 'Use a saved login?');
    assert.equal(await first.page.locator('#password-login-save').isVisible(), false);
    assert.equal(await first.page.locator('#password-login-username').textContent(), 'captured-user');
    assert.ok(!(await first.page.locator('#password-login-bar').textContent()).includes('approved-secret'));
    assert.equal(await first.page.evaluate(() => window.tabManager.getActiveWebview().executeJavaScript('document.querySelector("[type=password]").value')), '');
    await fs.mkdir(path.join(root, 'output/playwright'), {recursive: true});
    await first.page.screenshot({path: path.join(root, 'output/playwright/password-login-suggestion.png')});
    await first.page.locator('#password-login-fill').click();
    await first.page.locator('#password-login-bar').waitFor({state: 'hidden'});
    assert.deepEqual(await first.page.evaluate(() => window.tabManager.getActiveWebview().executeJavaScript('[document.querySelector("[name=username]").value==="captured-user", document.querySelector("[type=password]").value==="approved-secret", document.querySelector("[type=password]").type, window.submitCount]')), [true, true, 'password', 0]);
    // Autofilled credentials must not cause another Save prompt on submission.
    await submitInGuest();
    assert.ok(await first.page.locator('#password-login-bar').isHidden() || await first.page.locator('#password-login-title').textContent() !== 'Save this password?');
    await enterInGuest('[type=password]', 'updated-approved-secret');
    await submitInGuest();
    await first.page.locator('#password-login-bar').waitFor({state: 'visible'});
    assert.equal(await first.page.locator('#password-login-title').textContent(), 'Save this password?');
    await first.page.locator('#password-login-save').click();
    await first.page.locator('#password-login-bar').waitFor({state: 'hidden'});
    const updated = (await first.page.evaluate(() => window.electronAPI.invoke('password-vault-list'))).filter(login => login.website === captureOrigin);
    assert.equal(updated.length, 1);
    assert.equal(await first.page.evaluate(id => window.electronAPI.invoke('password-vault-reveal', {id}), updated[0].id), 'updated-approved-secret');
    const shadowUrl = new URL('/shadow-login', loginUrl).href;
    await first.page.evaluate(url => window.tabManager.createTab(url), shadowUrl);
    await first.page.waitForFunction(async find => {
      try {return await window.tabManager.getActiveWebview().executeJavaScript(`!!${find}('[type=password]')`);} catch {return false;}
    }, findGuest);
    await enterInGuest('[name=username]', 'shadow-login-user');
    // Reddit-style Show password controls change the native input to text.
    await first.page.evaluate(find => window.tabManager.getActiveWebview().executeJavaScript(`${find}('[type=password]').type='text'`), findGuest);
    await enterInGuest('[autocomplete=current-password]', 'shadow-login-secret');
    await submitInGuest();
    await first.page.locator('#password-login-bar').waitFor({state: 'visible'});
    assert.equal(await first.page.locator('#password-login-title').textContent(), 'Save this password?');
    assert.equal(await first.page.locator('#password-login-username').textContent(), 'shadow-login-user');
    await first.page.locator('#password-login-save').click();
    await first.page.locator('#password-login-bar').waitFor({state: 'hidden'});
    await first.page.evaluate(url => window.tabManager.createTab(url), shadowUrl);
    await first.page.locator('#password-login-bar').waitFor({state: 'visible'});
    const shadowAccount = await first.page.evaluate(() => [...document.getElementById('password-login-account').options].find(option => option.textContent.startsWith('shadow-login-user'))?.value);
    assert.ok(shadowAccount);
    await first.page.locator('#password-login-account').selectOption(shadowAccount);
    await first.page.locator('#password-login-fill').click();
    await first.page.waitForFunction(() => document.getElementById('password-login-bar').hidden ||
      (document.getElementById('password-login-status').textContent && document.getElementById('password-login-status').textContent !== 'Filling login…'));
    assert.equal(await first.page.locator('#password-login-bar').isHidden(), true, await first.page.locator('#password-login-status').textContent());
    await first.page.locator('#password-login-bar').waitFor({state: 'hidden'});
    assert.deepEqual(await first.page.evaluate(find => window.tabManager.getActiveWebview().executeJavaScript(
      `[${find}('[name=username]').value==='shadow-login-user',${find}('[type=password]').value==='shadow-login-secret',window.submitCount]`
    ), findGuest), [true, true, 0]);
  } finally {
    await Promise.allSettled(apps.reverse().map(app => app.close()));
    await new Promise(resolve => server.close(resolve));
    await fs.rm(directory, {recursive: true, force: true});
  }
});
