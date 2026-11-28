const {describe, test, before, after, beforeEach} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const {_electron: electron} = require('playwright');

describe('Orbit desktop navigation and sessions', {timeout: 60000}, () => {
  let app, page, profile, server, baseUrl;
  const root = path.resolve(__dirname, '../..');
  const artifactId = '4e8d54e7-20a9-443e-920b-4bed5201445b';

  async function launch() {
    app = await electron.launch({
      args: [root, '--orbit-profile=legacy-profile'], cwd: root, timeout: 30000,
      env: {...process.env, ORBIT_USER_DATA_DIR: profile, OPENCODE_TERMINAL_ENABLED: 'false'}
    });
    page = await app.firstWindow();
    page.setDefaultTimeout(10000);
    await page.waitForFunction(() => window.workspacePanel?.ready);
  }

  async function waitForGuest(expression, accept) {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const value = await page.evaluate(expression => window.tabManager.getActiveWebview().executeJavaScript(expression), expression).catch(() => undefined);
      if (accept(value)) return value;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error(`Guest condition timed out: ${expression}`);
  }

  before(async () => {
    profile = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-desktop-test-'));
    const artifactDirectory = path.join(profile, 'opencode-artifacts');
    await fs.mkdir(artifactDirectory);
    await fs.writeFile(path.join(artifactDirectory, artifactId),
      '<h1>Interactive report</h1><script>window.reportInteractive = true;</script>');
    await fs.writeFile(path.join(artifactDirectory, 'manifest.json'), JSON.stringify({
      version: 1, artifacts: [{id: artifactId, name: 'security.html', contentType: 'text/html', createdAt: new Date().toISOString()}]
    }));
    // Keep desktop tests deterministic and offline; signed fetching is covered in unit tests.
    await fs.writeFile(path.join(profile, 'update-check-state.json'), JSON.stringify({
      lastAttempt: Date.now(), dismissed: [], cached: null
    }));
    server = http.createServer((request, response) => {
      if (request.url === '/find') {
        response.writeHead(200, {'Content-Type': 'text/html'});
        response.end('<title>Find test</title><p>findneedle one</p><p>findneedle two</p><p>findneedle three</p>');
        return;
      }
      if (request.url.startsWith('/download/')) {
        const contents = request.url.slice('/download/'.length);
        response.writeHead(200, {
          'Content-Disposition': 'attachment; filename="1.txt"',
          'Content-Type': 'text/plain',
          'Content-Length': Buffer.byteLength(contents)
        });
        response.end(contents);
        return;
      }
      const title = request.url === '/second' ? 'Second page' : 'First page';
      response.writeHead(200, {'Content-Type': 'text/html'});
      response.end(`<title>${title}</title><h1>${title}</h1><a href="/second">Next page</a>`);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    await launch();
  });

  after(async () => {
    try { if (app) await app.close(); }
    finally {
      if (server) await new Promise(resolve => server.close(resolve));
      if (profile) await fs.rm(profile, {recursive: true, force: true});
    }
  });

  beforeEach(async () => {
    await app.evaluate(({app, BrowserWindow}) => {app.focus({steal: true}); BrowserWindow.getAllWindows()[0].focus();});
    await page.evaluate(() => {
      document.getElementById('toolbar-more-menu').open = false;
      window.terminalPanel.hide();
      return window.workspacePanel.switchSession();
    });
    if (await page.locator('#workspace-dialog').evaluate(dialog => dialog.open)) {
      await page.getByRole('button', {name: 'Close', exact: true}).click();
    }
  });

  test('starts with a visible window and an automatically saved session', async () => {
    assert.equal(await page.title(), 'Orbit Browser');
    assert.equal(await page.locator('#profiles-btn, #profiles-dialog, #profile-network-status').count(), 0);
    assert.equal(await app.evaluate(({app}) => app.getPath('userData')), profile);
    assert.match(await page.evaluate(async () => {
      try { await window.electronAPI.invoke('profiles-state'); return ''; }
      catch (error) { return error.message; }
    }), /invalid|not allowed/i);
    assert.equal(await app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0].isVisible()), true);
    assert.equal(await page.locator('.tab').count(), 1);
    const saved = await page.evaluate(async () => {
      await window.workspacePanel.autosave();
      return (await window.electronAPI.invoke('workspace-list')).find(item => item.id === window.workspacePanel.currentSession.id);
    });
    assert.match(saved.name, /^Session /);
    assert.equal(saved.session.tabs[0].url, 'about:blank');
  });

  test('saves simultaneous downloads with the same filename and clears them after completion', async () => {
    const directory = path.join(profile, 'downloads');
    await fs.mkdir(directory);
    await fs.writeFile(path.join(directory, '1.txt'), 'existing');
    await app.evaluate(({app}, directory) => app.setPath('downloads', directory), directory);
    await page.evaluate(url => window.tabManager.createTab(url), baseUrl);
    await waitForGuest('document.title', title => title === 'First page');
    const guestId = await page.evaluate(() => window.tabManager.getActiveWebview().getWebContentsId());
    await app.evaluate(({webContents}, {guestId, baseUrl}) => {
      for (const value of ['first', 'second', 'third']) webContents.fromId(guestId).downloadURL(baseUrl + '/download/' + value);
    }, {guestId, baseUrl});

    await page.waitForFunction(() => document.querySelectorAll('.download-status__item--completed').length === 3);
    assert.equal(await fs.readFile(path.join(directory, '1.txt'), 'utf8'), 'existing');
    const saved = await Promise.all([1, 2, 3].map(index => fs.readFile(path.join(directory, `1 (${index}).txt`), 'utf8')));
    assert.deepEqual(saved.sort(), ['first', 'second', 'third']);
    await page.getByRole('button', {name: 'Hide download panel'}).click();
    assert.equal(await page.locator('#download-status-bar').isHidden(), true);
    await page.locator('#toolbar-more-menu summary').click();
    await page.locator('#show-downloads-btn').press('Enter');
    await page.getByRole('button', {name: 'Clear finished downloads'}).press('Enter');
    await page.locator('#download-status-bar').waitFor({state: 'hidden'});
    assert.equal((await fs.readdir(directory)).length, 4);
  });

  test('Ctrl+F with focus in the webpage finds matches in the active tab', async () => {
    await page.evaluate(url => window.tabManager.createTab(url), baseUrl + '/find');
    await waitForGuest('document.title', title => title === 'Find test');
    const id = await page.evaluate(() => window.tabManager.getActiveWebview().getWebContentsId());
    await app.evaluate(({webContents}, id) => {
      const guest = webContents.fromId(id);
      guest.focus();
      guest.sendInputEvent({ type: 'keyDown', keyCode: 'F', modifiers: ['control'] });
      guest.sendInputEvent({ type: 'keyUp', keyCode: 'F', modifiers: ['control'] });
    }, id);
    const input = page.getByRole('searchbox', {name: 'Find in page'});
    await input.fill('findneedle');
    const waitForCount = expected => page.waitForFunction(
      text => document.querySelector('#page-find-count').textContent === text, expected
    );
    await waitForCount('1 of 3');
    await input.press('Enter');
    await waitForCount('2 of 3');
    await input.press('Shift+Enter');
    await waitForCount('1 of 3');
    await input.fill('no such match');
    await waitForCount('No matches');
    await input.press('Escape');
    assert.equal(await input.isHidden(), true);
    await page.evaluate(url => window.tabManager.createTab(url), baseUrl + '/second');
    await waitForGuest('document.title', title => title === 'Second page');
    await page.locator('#url-input').focus();
    await app.evaluate(({BrowserWindow}) => {
      const host = BrowserWindow.getAllWindows()[0].webContents;
      const modifiers = [process.platform === 'darwin' ? 'meta' : 'control'];
      host.sendInputEvent({ type: 'keyDown', keyCode: 'F', modifiers });
      host.sendInputEvent({ type: 'keyUp', keyCode: 'F', modifiers });
    });
    await input.fill('findneedle');
    await waitForCount('No matches');
    await input.press('Escape');
  });

  test('Ctrl+click on an OpenAgent hyperlink opens a managed tab with Find in Page', async () => {
    const counts = await page.evaluate(async url => {
      const terminal = window.terminalPanel;
      terminal.showTerminal();
      terminal.xterm.reset();
      const hyperlink = `\x1b]8;;${url}\x07Open example\x1b]8;;\x07`;
      await new Promise(resolve => terminal.xterm.write(hyperlink, resolve));
      return { tabs: window.tabManager.tabs.length };
    }, baseUrl + '/find');
    const row = page.locator('#opencode-terminal .xterm-rows > div').filter({hasText: 'Open example'});
    await row.waitFor();
    const box = await row.boundingBox();
    await page.mouse.move(box.x + 20, box.y + box.height / 2);
    await page.keyboard.down('Control');
    try {
      await page.mouse.click(box.x + 20, box.y + box.height / 2);
    } finally {
      await page.keyboard.up('Control');
    }
    await waitForGuest('document.title', title => title === 'Find test');
    assert.equal(await page.evaluate(() => window.tabManager.tabs.length), counts.tabs + 1);
    assert.equal(await app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows().length), 1);
    await page.locator('#terminal-hide-btn').click();
    const id = await page.evaluate(() => window.tabManager.getActiveWebview().getWebContentsId());
    await app.evaluate(({webContents}, id) => {
      const guest = webContents.fromId(id);
      guest.focus();
      guest.sendInputEvent({type: 'keyDown', keyCode: 'F', modifiers: ['control']});
      guest.sendInputEvent({type: 'keyUp', keyCode: 'F', modifiers: ['control']});
    }, id);
    const input = page.getByRole('searchbox', {name: 'Find in page'});
    await input.fill('findneedle');
    await page.waitForFunction(() => document.querySelector('#page-find-count').textContent === '1 of 3');
    await input.press('Escape');
  });

  test('displays update notices in the main window and Settings and dismisses both', async () => {
    const state = await page.evaluate(() => window.electronAPI.invoke('updates-get-state'));
    assert.equal(state.currentVersion, `v${require('../../package.json').version}`);
    // Exercise the real preload event and UI without replacing the production signing key.
    await app.evaluate(({BrowserWindow}) => {
      BrowserWindow.getAllWindows()[0].webContents.send('updates-status', {
        currentVersion: 'v1.1.0',
        update: { version: 'v1.1.1', downloadUrl: 'https://cookthisapp.com/download' }
      });
    });
    const mainNotice = page.locator('.update-notice--main');
    await mainNotice.waitFor({state: 'visible'});
    assert.match(await mainNotice.textContent(), /A newer version is available/);
    await page.evaluate(() => window.settingsPanel.show());
    const settingsNotice = page.locator('#settings-panel [data-update-notice]');
    await settingsNotice.waitFor({state: 'visible'});
    assert.equal(await settingsNotice.locator('a').getAttribute('href'), 'https://cookthisapp.com/download');
    await settingsNotice.getByRole('button', {name: 'Dismiss update notice'}).click();
    await settingsNotice.waitFor({state: 'hidden'});
    await mainNotice.waitFor({state: 'hidden'});
    await page.getByRole('button', {name: 'Close settings', exact: true}).click();
  });

  test('navigates pages and goes back using the real guest webview', async () => {
    for (const pathname of ['/first', '/second']) {
      await page.locator('#url-input').fill(baseUrl + pathname);
      await page.locator('#url-input').press('Enter');
      await page.waitForFunction(url => window.tabManager.getActiveTab()?.url === url, baseUrl + pathname);
      await page.waitForFunction(() => window.tabManager.getActiveTab()?.loadState === 'idle');
    }
    await page.waitForFunction(() => !document.getElementById('back-btn').disabled);
    await page.locator('#back-btn').click();
    await page.waitForFunction(url => window.tabManager.getActiveTab()?.url === url, baseUrl + '/first');
    assert.equal(await page.locator('#url-input').inputValue(), baseUrl + '/first');
  });

  test('creates, switches, and closes tabs', async () => {
    await page.getByRole('button', {name: 'New tab', exact: true}).click();
    assert.equal(await page.locator('.tab').count(), 2);
    assert.equal(await page.locator('webview').count(), 2);
    await page.locator('.tab').first().click();
    assert.equal(await page.locator('.tab').first().evaluate(tab => tab.classList.contains('active')), true);
    await page.locator('.tab-close-btn').last().click();
    assert.equal(await page.locator('.tab').count(), 1);
    assert.equal(await page.locator('.tab.active').count(), 1);
  });

  test('toggles per-tab network and global JavaScript controls independently', async () => {
    for (const selector of ['#toggle-network-btn', '#toggle-js-btn']) {
      const button = page.locator(selector);
      const original = await button.getAttribute('class');
      await button.click();
      await page.waitForFunction(({selector, original}) => document.querySelector(selector).className !== original, {selector, original});
      assert.notEqual(await button.getAttribute('class'), original);
      await button.click();
      await page.waitForFunction(({selector, original}) => document.querySelector(selector).className === original, {selector, original});
      assert.equal(await button.getAttribute('class'), original);
    }
  });

  test('toggles cache from the overflow menu', async () => {
    await page.locator('#toolbar-more-menu > summary').click();
    const button = page.locator('#toggle-cache-btn');
    const original = await button.getAttribute('class');
    await button.press('Space');
    await page.waitForFunction(({selector, original}) => document.querySelector(selector).className !== original, {selector: '#toggle-cache-btn', original}, {timeout: 30000});
    assert.notEqual(await button.getAttribute('class'), original);
    await page.locator('#toolbar-more-menu > summary').click();
    await button.press('Space');
    await page.waitForFunction(({selector, original}) => document.querySelector(selector).className === original, {selector: '#toggle-cache-btn', original}, {timeout: 30000});
    assert.equal(await button.getAttribute('class'), original);
  });

  test('finds unloaded tabs by title and website in both layouts without loading them', async () => {
    await page.evaluate(() => {
      for (const [title, url] of [['Orbit release', 'https://github.com/searchrome/orbit'], ['Notes', 'https://example.org']]) {
        const id = window.tabManager.createTab(url, {title, activate: false, deferLoad: true});
        window.tabManager.setTabGroup(id, 'Later');
      }
      window.tabManager.toggleTabGroup('Later');
    });
    await page.getByRole('button', {name: 'Search tabs', exact: true}).click();
    await page.locator('#tab-search-input').fill('github release');
    assert.equal(await page.locator('.tab:visible').count(), 1);
    assert.equal(await page.locator('.tab:visible .tab-title').textContent(), 'Orbit release');
    const unloaded = await page.evaluate(() => window.tabManager.tabs.filter(tab => tab.group === 'Later').every(tab => tab.webview === null));
    assert.equal(unloaded, true);
    await page.locator('#tab-layout-btn').click();
    const search = await page.locator('#tab-search').boundingBox();
    const tabs = await page.locator('#tab-bar').boundingBox();
    assert.ok(search.y + search.height <= tabs.y);
    await page.locator('#tab-search-input').press('Escape');
    await page.locator('#tab-layout-btn').click();
  });

  test('remote index pages receive no native API and unsafe AI navigation changes nothing', async () => {
    await page.locator('#url-input').fill(baseUrl + '/index.html');
    await page.locator('#url-input').press('Enter');
    await page.waitForFunction(() => window.tabManager.getActiveTab()?.loadState === 'idle');
    const exposure = await page.evaluate(() => window.tabManager.getActiveWebview().executeJavaScript('({app: typeof window.electronAPI, reader: typeof window.transformedViewAPI, recovery: typeof window.crashedTabAPI})'));
    assert.deepEqual(exposure, {app: 'undefined', reader: 'undefined', recovery: 'undefined'});
    const result = await page.evaluate(async () => {
      const before = window.tabManager.getSessionSnapshot();
      const failures = [];
      for (const tool of ['open_tab', 'navigate_tab']) {
        for (const url of ['file:///tmp/should-not-open', 'javascript:alert(1)', 'data:text/html,unsafe']) {
          failures.push(await window.browserToolDispatcher.execute(tool, {url, tabId: window.tabManager.activeTabId}));
        }
      }
      return {before, after: window.tabManager.getSessionSnapshot(), failures};
    });
    assert.deepEqual(result.after, result.before);
    assert.ok(result.failures.every(result => result.ok === false && result.error.code === 'unsafe_url_scheme'));
  });

  test('OpenAgent groups research and results and keeps the result after cleanup', async () => {
    const outcome = await page.evaluate(async ({ baseUrl, artifactId }) => {
      const dispatcher = window.browserToolDispatcher;
      const task = { _taskId: 'task-a', _taskName: 'Weekly research' };
      const original = window.tabManager.getActiveTab().id;
      const research = await dispatcher.execute('open_tab', { ...task, url: baseUrl });
      const result = await dispatcher.execute('open_tab', {
        ...task,
        url: `http://127.0.0.1:1/artifact/${artifactId}/${'a'.repeat(32)}/view`
      });
      const group = id => window.tabManager.getTabById(id)?.group || '';
      const groups = [group(original), group(research.data.id), group(result.data.id)];
      const cleanup = await dispatcher.execute('cleanup_task_tabs', { taskId: task._taskId });
      return { groups, closed: cleanup.data.closedTabIds, research: research.data.id,
        originalStillOpen: !!window.tabManager.getTabById(original), resultGroup: group(result.data.id) };
    }, {baseUrl, artifactId});
    assert.deepEqual(outcome.groups, ['', 'Weekly research', 'Weekly research']);
    assert.deepEqual(outcome.closed, [outcome.research]);
    assert.equal(outcome.originalStillOpen, true);
    assert.equal(outcome.resultGroup, 'Weekly research');
    await waitForGuest('window.reportInteractive', value => value === true);
  });

  test('pinned interactive artifacts reopen after restart and keep their sandbox', async () => {
    const staleUrl = `http://127.0.0.1:1/artifact/${artifactId}/${'a'.repeat(32)}/view`;
    const reference = `browser://artifact/${artifactId}`;
    await page.evaluate(url => {
      const id = window.tabManager.createTab(url, {deferLoad: true, activate: false});
      window.tabManager.setTabGroup(id, 'CookThisApp');
      window.tabManager.switchToTab(id);
    }, staleUrl);
    await waitForGuest('window.reportInteractive', value => value === true);
    const firstAddress = await page.evaluate(() => window.tabManager.getActiveTab().loadUrl);
    assert.notEqual(firstAddress, staleUrl);
    await page.evaluate(() => window.workspacePanel.autosave());
    await app.close();
    await launch();
    await waitForGuest('window.reportInteractive', value => value === true);
    const active = await page.evaluate(() => {
      const {url, loadUrl, group} = window.tabManager.getActiveTab();
      return {url, loadUrl, group};
    });
    assert.equal(active.url, reference);
    assert.equal(active.group, 'CookThisApp');
    assert.notEqual(active.loadUrl, firstAddress);
    const result = await page.evaluate(() => window.tabManager.getActiveWebview().executeJavaScript(`(async () => {
      let access;
      try { await fetch(new URL('/tool', location.href), {method: 'POST', body: '{}'}); access = 'allowed'; }
      catch { access = 'blocked'; }
      return {origin: window.origin, native: typeof window.electronAPI, interactive: window.reportInteractive, access};
    })()`));
    assert.deepEqual(result, {origin: 'null', native: 'undefined', interactive: true, access: 'blocked'});
  });

  test('recovery pages have a narrow bridge that disappears when the original page is recovered', async () => {
    await page.evaluate(url => window.tabManager.createTab(url, {title: 'Recover me', recoveryPaused: true}), baseUrl + '/first');
    await page.waitForFunction(() => window.tabManager.getActiveTab()?.loadState === 'crashed');
    await waitForGuest('typeof window.crashedTabAPI', value => value === 'object');
    const exposed = await page.evaluate(() => window.tabManager.getActiveWebview().executeJavaScript('typeof window.electronAPI'));
    assert.equal(exposed, 'undefined');
    await page.evaluate(() => window.tabManager.getActiveWebview().executeJavaScript('document.getElementById("reload-page").click(); true').catch(() => undefined));
    try {
      await page.waitForFunction(() => !window.tabManager.getActiveTab()?.crashed && window.tabManager.getActiveTab()?.loadState === 'idle');
    } catch (error) {
      console.error(await page.evaluate(() => ({crashed: window.tabManager.getActiveTab()?.crashed, state: window.tabManager.getActiveTab()?.loadState, crashPage: window.tabManager.getActiveTab()?.crashPage})));
      throw error;
    }
    await waitForGuest('document.body.innerText.includes("First page")', value => value === true);
    const after = await page.evaluate(() => window.tabManager.getActiveWebview().executeJavaScript('typeof window.crashedTabAPI'));
    assert.equal(after, 'undefined');
  });

  test('bundled reading views retain their narrow data bridge and render source content', async () => {
    await page.evaluate(sourceUrl => window.transformedViewManager.create({name: 'Security reader', sourceUrl, recipe: {rootSelector: 'h1'}}), baseUrl + '/first');
    await waitForGuest('typeof window.transformedViewAPI', value => value === 'object');
    await waitForGuest('document.body.innerText.includes("First page")', value => value === true);
    assert.equal(await page.evaluate(() => window.tabManager.getActiveWebview().executeJavaScript('typeof window.electronAPI')), 'undefined');
  });

  test('renames and restores the last session after a clean desktop restart', async () => {
    await page.getByRole('button', {name: 'New tab', exact: true}).click();
    await page.evaluate(() => window.tabManager.setTabGroup(window.tabManager.activeTabId, 'Work'));
    await page.getByRole('button', {name: 'Sessions', exact: true}).click();
    await page.locator('#session-name').fill('Persistent workspace');
    await page.locator('#session-name').press('Enter');
    try {
      await page.waitForFunction(() => window.workspacePanel.currentSession.name === 'Persistent workspace');
    } catch (error) {
      console.error(await page.evaluate(() => ({current: window.workspacePanel.currentSession.name, input: document.getElementById('session-name').value, status: document.getElementById('workspace-status').textContent, saving: window.workspacePanel.saveState})));
      throw error;
    }
    const id = await page.evaluate(async () => {
      await window.workspacePanel.autosave();
      return window.workspacePanel.currentSession.id;
    });
    await app.close();
    app = null;
    await launch();
    const restored = await page.evaluate(() => ({id: window.workspacePanel.currentSession.id, name: window.workspacePanel.currentSession.name, tabs: window.tabManager.getSessionSnapshot().tabs}));
    assert.equal(restored.id, id);
    assert.equal(restored.name, 'Persistent workspace');
    assert.equal(restored.tabs.length, 2);
    assert.equal(restored.tabs[1].group, 'Work');
  });
});
