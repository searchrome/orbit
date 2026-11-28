const DEFAULT_DRAWER_HEIGHT = 340;
const MIN_DRAWER_HEIGHT = 180;
const MAX_DRAWER_HEIGHT = 720;
const DEFAULT_DRAWER_WIDTH = 420;
const MIN_DRAWER_WIDTH = 300;
const MAX_DRAWER_WIDTH = 720;

function clampHeight(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) return DEFAULT_DRAWER_HEIGHT;
    return Math.max(MIN_DRAWER_HEIGHT, Math.min(MAX_DRAWER_HEIGHT, Math.round(number)));
}

function clampWidth(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) return DEFAULT_DRAWER_WIDTH;
    return Math.max(MIN_DRAWER_WIDTH, Math.min(MAX_DRAWER_WIDTH, Math.round(number)));
}

function normalizeDock(value) {
    return value === 'left' ? 'left' : 'bottom';
}

export default class TerminalPanel {
    constructor({ onBrowserControlChange = null, onOpenLink = null } = {}) {
        this.panel = document.getElementById('terminal-panel');
        this.terminalHost = document.getElementById('opencode-terminal');
        this.statusNode = document.getElementById('terminal-status');
        this.modelDisplay = document.getElementById('terminal-model-display');
        this.newSessionButton = document.getElementById('terminal-new-session-btn');
        this.sessionDialog = document.getElementById('opencode-sessions-dialog');
        this.currentSessionButton = document.getElementById('opencode-session-current');
        this.hideButton = document.getElementById('terminal-hide-btn');
        this.closeButton = document.getElementById('terminal-close-btn');
        this.resizer = document.getElementById('terminal-resizer');
        this.dockBottomButton = document.getElementById('terminal-dock-bottom-btn');
        this.dockLeftButton = document.getElementById('terminal-dock-left-btn');
        this.xterm = null;
        this.fitAddon = null;
        this.resizeObserver = null;
        this.drawerHeight = DEFAULT_DRAWER_HEIGHT;
        this.drawerWidth = DEFAULT_DRAWER_WIDTH;
        this.dock = 'bottom';
        this.state = 'stopped';
        this.restartAfterStop = false;
        this.pendingRestartOptions = null;
        this.startRequested = false;
        this.ready = false;
        this.enabled = true;
        this.browserControlActive = false;
        this.onBrowserControlChange = onBrowserControlChange;
        this.onOpenLink = onOpenLink;

        if (!this.panel || !this.terminalHost || !this.modelDisplay) return;

        this.initializeTerminal();
        this.bindEvents();
        this.settingsReady = this.loadSettings();
    }

    initializeTerminal() {
        if (typeof window.Terminal !== 'function' || !window.FitAddon?.FitAddon) {
            this.setStatus('error', 'Terminal renderer failed to load.');
            return;
        }
        this.xterm = new window.Terminal({
            cursorBlink: true,
            fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
            fontSize: 13,
            lineHeight: 1.15,
            scrollback: 5_000,
            linkHandler: {
                activate: (event, url) => {
                    if (event.button !== 0) return;
                    event.preventDefault();
                    this.onOpenLink?.(url);
                }
            },
            theme: { background: '#0d1117', foreground: '#d1d5db', cursor: '#e2e8f0', selectionBackground: '#334155' }
        });
        this.fitAddon = new window.FitAddon.FitAddon();
        this.xterm.loadAddon(this.fitAddon);
        this.xterm.open(this.terminalHost);
        this.xterm.writeln('\x1b[2mOpenCode terminal is ready. Change the model in Settings, then open the drawer to begin.\x1b[0m');
        this.xterm.onData((data) => {
            if (this.state === 'running' || this.state === 'starting') {
                window.electronAPI.send('opencode-terminal-input', data);
            }
        });
        this.resizeObserver = new ResizeObserver(() => this.fitTerminal());
        this.resizeObserver.observe(this.terminalHost);
        this.ready = true;
    }

    bindEvents() {
        window.electronAPI.on('opencode-terminal-output', (data) => this.xterm?.write(String(data || '')));
        window.electronAPI.on('opencode-terminal-status', (status) => this.handleStatus(status || {}));
        this.closeButton?.addEventListener('click', () => this.close());
        this.hideButton?.addEventListener('click', () => this.hide());
        this.newSessionButton?.addEventListener('click', () => this.openSessionPicker());
        document.getElementById('opencode-sessions-close')?.addEventListener('click', () => this.sessionDialog.close());
        document.getElementById('opencode-session-create')?.addEventListener('click', () => this.chooseSession());
        this.currentSessionButton?.addEventListener('click', () => {
            this.sessionDialog.close();
            this.showTerminal();
        });
        this.dockBottomButton?.addEventListener('click', () => this.setDock('bottom', true));
        this.dockLeftButton?.addEventListener('click', () => this.setDock('left', true));
        window.addEventListener('opencode-settings-saved', (event) => this.setModel(event.detail?.model));
        this.resizer?.addEventListener('pointerdown', (event) => this.startResize(event));
    }

    async loadSettings() {
        try {
            const settings = await window.electronAPI.invoke('opencode-terminal-get-settings', {layoutOnly: true});
            this.setModel(settings.model);
            this.setDrawerHeight(settings.drawerHeight || DEFAULT_DRAWER_HEIGHT, false);
            this.setDrawerWidth(settings.drawerWidth || DEFAULT_DRAWER_WIDTH, false);
            this.setDock(settings.dock, false);
        } catch (error) {
            this.setStatus('error', error?.message || 'Could not load OpenCode settings.');
        }
    }

    getLaunchOptions() {
        return {
            model: this.modelDisplay.textContent.trim(),
            cols: this.xterm?.cols || 120,
            rows: this.xterm?.rows || 28,
            drawerHeight: this.drawerHeight,
            drawerWidth: this.drawerWidth,
            dock: this.dock
        };
    }

    async saveSettings(launchOptions = this.getLaunchOptions()) {
        try {
            const settings = await window.electronAPI.invoke('opencode-terminal-save-settings', launchOptions);
            if (settings?.model) this.setModel(settings.model);
            return settings;
        } catch (error) {
            this.setStatus('error', error?.message || 'Could not save OpenCode settings.');
            return null;
        }
    }

    async show() {
        if (!this.panel || !this.enabled) return;
        await this.settingsReady;
        await this.openSessionPicker();
    }

    showTerminal() {
        document.body.classList.add('terminal-open');
        this.panel.hidden = false;
        this.fitTerminal();
        this.xterm?.focus();
    }

    async chooseSession(resumeId) {
        this.sessionDialog.close();
        this.showTerminal();
        await this.startNewSession(resumeId);
    }

    async openSessionPicker() {
        if (!this.enabled || !this.sessionDialog || this.sessionDialog.open) return;
        if (this.currentSessionButton) this.currentSessionButton.hidden = !['running', 'starting'].includes(this.state);
        this.sessionDialog.showModal();
        await this.refreshSessionPicker();
    }

    async refreshSessionPicker() {
        const status = document.getElementById('opencode-sessions-status');
        const list = document.getElementById('opencode-sessions-list');
        status.textContent = 'Loading saved sessions…';
        list.replaceChildren();
        try {
            const { sessions, running } = await window.electronAPI.invoke('opencode-saved-sessions-list');
            if (!this.sessionDialog.open) return;
            if (this.currentSessionButton) this.currentSessionButton.hidden = !running && this.state !== 'starting';
            status.textContent = running ? 'Choosing another session stops the current one.'
                : sessions.length ? '' : 'No saved OpenCode sessions.';
            for (const session of sessions) {
                const row = document.createElement('li');
                row.dataset.sessionId = session.id;
                const open = document.createElement('button');
                open.type = 'button';
                open.className = 'toolbar-btn opencode-session-open';
                open.textContent = session.title;
                if (session.updated) {
                    const date = document.createElement('small');
                    date.textContent = new Date(session.updated).toLocaleString();
                    open.append(date);
                }
                open.addEventListener('click', () => this.chooseSession(session.id));
                const remove = document.createElement('button');
                remove.type = 'button';
                remove.className = 'toolbar-btn';
                remove.textContent = '🗑';
                remove.setAttribute('aria-label', `Delete ${session.title}`);
                remove.addEventListener('click', async () => {
                    const hadFocus = document.activeElement === remove;
                    remove.disabled = true;
                    try {
                        const result = await window.electronAPI.invoke('opencode-saved-session-delete', { id: session.id });
                        if (result.closedSession) {
                            this.handleStatus({ state: 'stopped' });
                            this.hide();
                        }
                        if (!result.deleted || !this.sessionDialog.open) return;
                        // The dialog may have been reopened while deletion was pending.
                        const deletedRow = [...list.children].find(item => item.dataset.sessionId === session.id);
                        if (!deletedRow) return;
                        const neighbor = deletedRow.nextElementSibling || deletedRow.previousElementSibling;
                        const shouldMoveFocus = deletedRow.contains(document.activeElement)
                            || (hadFocus && document.activeElement === document.body);
                        deletedRow.remove();
                        status.textContent = list.children.length ? '' : 'No saved OpenCode sessions.';
                        if (shouldMoveFocus) {
                            const nextControl = neighbor?.querySelector('.opencode-session-open')
                                || document.getElementById('opencode-session-create');
                            nextControl?.focus({ preventScroll: true });
                        }
                    } catch (error) {
                        if (row.isConnected && this.sessionDialog.open) status.textContent = error.message;
                    } finally {
                        remove.disabled = false;
                    }
                });
                row.append(open, remove);
                list.append(row);
            }
        } catch (error) {
            status.textContent = error.message;
        }
    }

    hide() {
        document.body.classList.remove('terminal-open');
        if (this.panel) this.panel.hidden = true;
    }

    async close() {
        if (this.closeButton.disabled) return;
        this.closeButton.disabled = true;
        try {
            if (await this.stop()) this.hide();
        } finally {
            this.closeButton.disabled = false;
        }
    }

    async startIfNeeded(launchOptions = this.getLaunchOptions()) {
        if (!this.ready || this.state === 'running' || this.state === 'starting' || this.startRequested) return;
        this.startRequested = true;
        this.setStatus('starting', 'Starting OpenCode…');
        try {
            const result = await window.electronAPI.invoke('opencode-terminal-start', launchOptions);
            if (result?.running) {
                this.state = 'running';
                this.setStatus('running', 'Running');
                if (result.session?.id) {
                    window.dispatchEvent(new CustomEvent('opencode-session-started', { detail: result.session }));
                }
            }
        } catch (error) {
            this.state = 'error';
            this.xterm?.writeln(`\r\n\x1b[31mOpenCode could not start: ${error?.message || error}\x1b[0m`);
            this.setStatus('error', error?.message || 'OpenCode could not start.');
        } finally {
            this.startRequested = false;
        }
    }

    async startNewSession(resumeId) {
        const restartOptions = this.getLaunchOptions();
        if (resumeId) restartOptions.resumeId = resumeId;
        const saved = await this.saveSettings(restartOptions);
        if (!saved) return;
        if (this.state === 'running' || this.state === 'starting' || this.state === 'stopping') {
            this.pendingRestartOptions = restartOptions;
            this.restartAfterStop = true;
            await this.stop({ preserveRestart: true });
            return;
        }
        await this.startIfNeeded(restartOptions);
    }

    async stop({ preserveRestart = false } = {}) {
        if (!preserveRestart) {
            this.restartAfterStop = false;
            this.pendingRestartOptions = null;
        }
        try {
            await window.electronAPI.invoke('opencode-terminal-stop');
            return true;
        } catch (error) {
            this.setStatus('error', error?.message || 'Could not stop OpenCode.');
            return false;
        }
    }

    handleStatus(status) {
        this.state = status.state || this.state;
        this.setStatus(this.state, status.message || '');
        if (this.currentSessionButton) this.currentSessionButton.hidden = !['running', 'starting'].includes(this.state);
        this.setBrowserControlActive(['starting', 'running', 'stopping'].includes(this.state));
        if (!this.pendingRestartOptions && status.model) this.setModel(status.model);
        if (this.state === 'stopped' && this.restartAfterStop) {
            this.restartAfterStop = false;
            const restartOptions = this.pendingRestartOptions || this.getLaunchOptions();
            this.pendingRestartOptions = null;
            this.startIfNeeded(restartOptions);
        }
    }

    setEnabled(enabled) {
        this.enabled = !!enabled;
        if (!this.enabled) {
            if (this.sessionDialog?.open) this.sessionDialog.close();
            this.hide();
            this.setStatus('stopped', 'OpenCode terminal is disabled.');
        }
    }

    setBrowserControlActive(active) {
        const next = !!active;
        if (this.browserControlActive === next) return;
        this.browserControlActive = next;
        this.onBrowserControlChange?.(next);
    }

    setStatus(state, message) {
        if (!this.statusNode) return;
        this.statusNode.dataset.state = state;
        this.statusNode.textContent = message || (state === 'running' ? 'Running' : 'Stopped');
    }

    setModel(model) {
        const value = typeof model === 'string' ? model.trim() : '';
        if (!value || !this.modelDisplay) return;
        this.modelDisplay.textContent = value;
        this.modelDisplay.title = `Model: ${value}. Change it in Settings.`;
    }

    fitTerminal() {
        if (!this.fitAddon || !this.xterm || this.panel?.hidden) return;
        requestAnimationFrame(() => {
            try {
                this.fitAddon.fit();
                window.electronAPI.send('opencode-terminal-resize', { cols: this.xterm.cols, rows: this.xterm.rows });
            } catch {
                // The terminal host may be temporarily hidden during layout.
            }
        });
    }

    startResize(event) {
        if (!this.panel) return;
        event.preventDefault();
        this.resizer?.setPointerCapture?.(event.pointerId);
        const isLeftDock = this.dock === 'left';
        const startPosition = isLeftDock ? event.clientX : event.clientY;
        const startSize = isLeftDock ? this.drawerWidth : this.drawerHeight;
        const onMove = (moveEvent) => {
            const position = isLeftDock ? moveEvent.clientX : moveEvent.clientY;
            const nextSize = isLeftDock
                ? startSize + (position - startPosition)
                : startSize + (startPosition - position);
            if (isLeftDock) this.setDrawerWidth(nextSize, false);
            else this.setDrawerHeight(nextSize, false);
        };
        const onEnd = () => {
            document.removeEventListener('pointermove', onMove);
            document.removeEventListener('pointerup', onEnd);
            document.removeEventListener('pointercancel', onEnd);
            this.saveSettings();
        };
        document.addEventListener('pointermove', onMove);
        document.addEventListener('pointerup', onEnd, { once: true });
        document.addEventListener('pointercancel', onEnd, { once: true });
    }

    setDrawerHeight(value, persist) {
        this.drawerHeight = clampHeight(value);
        document.documentElement.style.setProperty('--terminal-drawer-height', `${this.drawerHeight}px`);
        this.fitTerminal();
        if (persist) this.saveSettings();
    }

    setDrawerWidth(value, persist) {
        this.drawerWidth = clampWidth(value);
        document.documentElement.style.setProperty('--terminal-drawer-width', `${this.drawerWidth}px`);
        this.fitTerminal();
        if (persist) this.saveSettings();
    }

    setDock(value, persist) {
        this.dock = normalizeDock(value);
        const isLeftDock = this.dock === 'left';
        document.body.classList.toggle('terminal-docked-left', isLeftDock);
        this.dockBottomButton?.setAttribute('aria-pressed', String(!isLeftDock));
        this.dockLeftButton?.setAttribute('aria-pressed', String(isLeftDock));
        this.resizer?.setAttribute('aria-orientation', isLeftDock ? 'vertical' : 'horizontal');
        this.fitTerminal();
        if (persist) this.saveSettings();
    }
}
