jest.unmock('fs');
jest.unmock('path');

const fs = require('node:fs');
const path = require('node:path');

function loadTerminalPanel() {
  const source = fs.readFileSync(path.join(__dirname, '../../terminal-panel.js'), 'utf8')
    .replace('export default class TerminalPanel', 'class TerminalPanel')
    .concat('\nmodule.exports = TerminalPanel;');
  const module = { exports: {} };
  new Function('module', 'exports', 'document', 'window', 'ResizeObserver', source)(
    module,
    module.exports,
    document,
    window,
    global.ResizeObserver
  );
  return module.exports;
}

describe('TerminalPanel model session handling', () => {
  beforeEach(() => {
    document.getElementById = Document.prototype.getElementById.bind(document);
    document.createElement = Document.prototype.createElement.bind(document);
    document.body.innerHTML = `
      <section id="terminal-panel" hidden><div id="opencode-terminal"></div></section>
      <span id="terminal-status"></span>
      <span id="terminal-model-display">provider/old-model</span>
      <button id="terminal-new-session-btn"></button>
      <button id="terminal-hide-btn"></button>
      <button id="terminal-close-btn"></button>
      <div id="terminal-resizer"></div>
      <button id="terminal-dock-bottom-btn"></button>
      <button id="terminal-dock-left-btn"></button>
    `;
    global.ResizeObserver = class {
      observe() {}
    };
    window.Terminal = class {
      constructor() {
        this.cols = 120;
        this.rows = 28;
      }
      loadAddon() {}
      open() {}
      writeln() {}
      write() {}
      focus() {}
      onData() {}
    };
    window.FitAddon = { FitAddon: class { fit() {} } };
  });

  afterEach(() => {
    delete global.ResizeObserver;
    delete window.Terminal;
    delete window.FitAddon;
    delete window.electronAPI;
  });

  test('restarts with the settings-selected model despite stale stop status', async () => {
    const invocations = [];
    window.electronAPI = {
      on: jest.fn(),
      send: jest.fn(),
      invoke: jest.fn(async (channel, payload) => {
        invocations.push([channel, payload]);
        if (channel === 'opencode-terminal-get-settings') {
          return { model: 'provider/old-model', drawerHeight: 340, drawerWidth: 420, dock: 'bottom' };
        }
        if (channel === 'opencode-terminal-save-settings') return payload;
        if (channel === 'opencode-terminal-stop') return { stopped: true };
        if (channel === 'opencode-terminal-start') {
          return { running: true, session: { model: payload.model } };
        }
        throw new Error(`Unexpected invoke: ${channel}`);
      })
    };

    const TerminalPanel = loadTerminalPanel();
    expect(document.getElementById('terminal-model-display')).not.toBeNull();
    const panel = new TerminalPanel();
    await panel.settingsReady;
    panel.state = 'running';
    panel.setModel('provider/new-model');

    await panel.startNewSession();
    panel.handleStatus({ state: 'stopping', model: 'provider/old-model' });
    panel.handleStatus({ state: 'stopped', model: 'provider/old-model' });
    await new Promise((resolve) => setTimeout(resolve, 0));

    const start = invocations.find(([channel]) => channel === 'opencode-terminal-start');
    expect(start[1].model).toBe('provider/new-model');
    expect(panel.modelDisplay.textContent).toBe('provider/new-model');
  });

  test('can persistently dock on the left and return to the bottom', async () => {
    window.electronAPI = {
      on: jest.fn(),
      send: jest.fn(),
      invoke: jest.fn(async (channel, payload) => {
        if (channel === 'opencode-terminal-get-settings') {
          return { model: 'provider/model', drawerHeight: 340, drawerWidth: 460, dock: 'left' };
        }
        if (channel === 'opencode-terminal-save-settings') return payload;
        throw new Error(`Unexpected invoke: ${channel}`);
      })
    };

    const TerminalPanel = loadTerminalPanel();
    const panel = new TerminalPanel();
    await panel.settingsReady;

    expect(document.body.classList.contains('terminal-docked-left')).toBe(true);
    expect(document.documentElement.style.getPropertyValue('--terminal-drawer-width')).toBe('460px');
    expect(document.getElementById('terminal-dock-left-btn').getAttribute('aria-pressed')).toBe('true');
    expect(document.getElementById('terminal-resizer').getAttribute('aria-orientation')).toBe('vertical');

    panel.setDock('bottom', false);
    expect(document.body.classList.contains('terminal-docked-left')).toBe(false);
    expect(document.getElementById('terminal-dock-bottom-btn').getAttribute('aria-pressed')).toBe('true');
    expect(document.getElementById('terminal-resizer').getAttribute('aria-orientation')).toBe('horizontal');
  });

  test('removes only a confirmed session row without reloading the open picker', async () => {
    document.body.insertAdjacentHTML('beforeend', `
      <dialog id="opencode-sessions-dialog" open>
        <button id="opencode-session-create">New session</button>
        <p id="opencode-sessions-status"></p>
        <ul id="opencode-sessions-list"></ul>
      </dialog>
    `);
    const sessions = [
      { id: 'ses_first', title: 'First session' },
      { id: 'ses_second', title: 'Second session' }
    ];
    const invoke = jest.fn(async channel => {
      if (channel === 'opencode-terminal-get-settings') return {};
      if (channel === 'opencode-saved-sessions-list') return { sessions, running: true };
      if (channel === 'opencode-saved-session-delete') return { deleted: true };
      throw new Error(`Unexpected invoke: ${channel}`);
    });
    window.electronAPI = { on: jest.fn(), send: jest.fn(), invoke };

    const TerminalPanel = loadTerminalPanel();
    const panel = new TerminalPanel();
    await panel.refreshSessionPicker();
    const list = document.getElementById('opencode-sessions-list');
    const retainedRow = list.lastElementChild;
    const deleteFirst = list.firstElementChild.querySelector('[aria-label="Delete First session"]');
    expect(deleteFirst.disabled).toBe(false);
    invoke.mockResolvedValueOnce({ deleted: false });
    deleteFirst.click();
    await Promise.resolve();
    expect(list.children).toHaveLength(2);
    expect(deleteFirst.disabled).toBe(false);

    deleteFirst.click();
    await Promise.resolve();

    expect(panel.sessionDialog.open).toBe(true);
    expect(list.children).toHaveLength(1);
    expect(list.firstElementChild).toBe(retainedRow);
    expect(invoke.mock.calls.filter(([channel]) => channel === 'opencode-saved-sessions-list')).toHaveLength(1);

    retainedRow.querySelector('[aria-label="Delete Second session"]').click();
    await Promise.resolve();
    expect(list.children).toHaveLength(0);
    expect(document.getElementById('opencode-sessions-status').textContent).toContain('No saved OpenCode sessions');
  });

  test('opens history while running and can return to or replace the current session', async () => {
    document.body.insertAdjacentHTML('beforeend', `
      <dialog id="opencode-sessions-dialog">
        <button id="opencode-session-current" hidden>Return to current session</button>
        <p id="opencode-sessions-status"></p>
        <ul id="opencode-sessions-list"></ul>
      </dialog>
    `);
    const dialog = document.getElementById('opencode-sessions-dialog');
    dialog.showModal = () => { dialog.open = true; };
    dialog.close = () => { dialog.open = false; };
    const invoke = jest.fn(async (channel, payload) => {
      if (channel === 'opencode-terminal-get-settings') return {};
      if (channel === 'opencode-saved-sessions-list') {
        return { running: true, sessions: [{ id: 'ses_other', title: 'Other session' }] };
      }
      if (channel === 'opencode-terminal-save-settings') return payload;
      if (channel === 'opencode-terminal-stop') return { stopped: true };
      if (channel === 'opencode-terminal-start') return { running: true };
      throw new Error(`Unexpected invoke: ${channel}`);
    });
    window.electronAPI = { on: jest.fn(), send: jest.fn(), invoke };
    const TerminalPanel = loadTerminalPanel();
    const panel = new TerminalPanel();
    panel.state = 'running';
    await panel.show();
    expect(dialog.open).toBe(true);
    expect(document.querySelector('.opencode-session-open').textContent).toBe('Other session');
    expect(panel.currentSessionButton.hidden).toBe(false);

    panel.currentSessionButton.click();
    expect(dialog.open).toBe(false);
    expect(panel.panel.hidden).toBe(false);
    expect(invoke).not.toHaveBeenCalledWith('opencode-terminal-stop');

    await panel.show();
    document.querySelector('.opencode-session-open').click();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(invoke).toHaveBeenCalledWith('opencode-terminal-stop');
    panel.handleStatus({ state: 'stopped' });
    expect(invoke).toHaveBeenCalledWith('opencode-terminal-start', expect.objectContaining({ resumeId: 'ses_other' }));
  });

  test('hides a running session with Hide and waits for it to stop with Close', async () => {
    let finishStop;
    const invoke = jest.fn(channel => {
      if (channel === 'opencode-terminal-get-settings') return Promise.resolve({});
      if (channel === 'opencode-terminal-stop') return new Promise(resolve => { finishStop = resolve; });
      throw new Error(`Unexpected invoke: ${channel}`);
    });
    window.electronAPI = { on: jest.fn(), send: jest.fn(), invoke };
    const TerminalPanel = loadTerminalPanel();
    const panel = new TerminalPanel();
    await panel.settingsReady;
    panel.state = 'running';
    panel.showTerminal();
    panel.hideButton.click();
    expect(panel.panel.hidden).toBe(true);
    expect(invoke).not.toHaveBeenCalledWith('opencode-terminal-stop');

    panel.showTerminal();
    panel.closeButton.click();
    expect(invoke).toHaveBeenCalledWith('opencode-terminal-stop');
    expect(panel.panel.hidden).toBe(false);
    finishStop({ stopped: true, running: false });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(panel.panel.hidden).toBe(true);
  });
});
