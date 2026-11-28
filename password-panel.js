export default class PasswordPanel {
  constructor() {
    this.dialog = document.getElementById('password-vault-dialog');
    this.form = document.getElementById('password-vault-form');
    this.list = document.getElementById('password-vault-list');
    this.search = document.getElementById('password-vault-search');
    this.entries = [];
    this.epoch = 0;
    this.loginOffers = new Map();
    this.loginOptions = new Map();
    this.loginBar = document.getElementById('password-login-bar');
    window.electronAPI.on('password-login-offer', offer => {this.loginOffers.set(offer.webContentsId, offer); this.renderLoginBar();});
    window.electronAPI.on('password-login-options', options => {this.loginOptions.set(options.webContentsId, options); this.renderLoginBar();});
    window.addEventListener('tab-switched', () => this.renderLoginBar());
    window.addEventListener('tab-session-changed', () => this.renderLoginBar());
    window.addEventListener('tab-closed', event => {
      try {const id = event.detail.tab.webview.getWebContentsId(); this.loginOffers.delete(id); this.loginOptions.delete(id);} catch {}
      this.renderLoginBar();
    });
    document.getElementById('password-login-save').addEventListener('click', () => this.saveLoginOffer());
    document.getElementById('password-login-fill').addEventListener('click', () => this.fillSuggestedLogin());
    document.getElementById('password-login-dismiss').addEventListener('click', () => this.dismissLoginOffer());
    document.getElementById('password-login-account').addEventListener('change', () => {
      const option = this.loginOptions.get(this.activeWebsite()?.id)?.logins.find(login => login.id === document.getElementById('password-login-account').value);
      document.getElementById('password-login-username').textContent = option?.username || 'No username';
    });
    document.getElementById('passwords-btn').addEventListener('click', () => this.show());
    document.getElementById('password-vault-close').addEventListener('click', () => this.hide());
    this.dialog.addEventListener('cancel', () => this.clear());
    this.dialog.addEventListener('close', () => this.clear());
    this.search.addEventListener('input', () => this.render());
    window.addEventListener('tab-switched', () => {if (this.dialog.open) this.render();});
    document.getElementById('password-vault-add').addEventListener('click', () => this.edit());
    document.getElementById('password-vault-cancel').addEventListener('click', () => this.resetEditor());
    this.form.addEventListener('submit', event => {event.preventDefault(); void this.save();});
    window.electronAPI.on('password-vault-hide', () => {this.loginOffers.clear(); this.loginOptions.clear(); this.hide(); this.renderLoginBar();});
  }
  status(message) { document.getElementById('password-vault-status').textContent = message; }
  async show() {
    this.loginBar.hidden = true;
    const menu = document.getElementById('toolbar-more-menu');
    if (menu) menu.open = false;
    if (!this.dialog.open) this.dialog.showModal();
    const epoch = ++this.epoch;
    document.getElementById('password-vault-description').textContent = 'Encrypted local storage';
    this.status('Opening secure storage…');
    try {
      const entries = await window.electronAPI.invoke('password-vault-list');
      if (epoch !== this.epoch || !this.dialog.open) return;
      this.entries = entries; this.render();
      this.status('');
      if (!entries.length) this.edit(); else this.search.focus();
    } catch (error) { if (epoch === this.epoch && this.dialog.open) this.status(error.message || 'Could not open secure storage.'); }
  }
  clear() {
    this.epoch++;
    this.hideRevealed();
    this.resetEditor();
    this.entries = [];
    this.list.replaceChildren();
    this.search.value = '';
    this.status('');
    this.renderLoginBar();
  }
  hide() { this.clear(); if (this.dialog.open) this.dialog.close(); }
  resetEditor() {
    this.editingId = null;
    this.form.reset();
    document.getElementById('password-vault-password').value = '';
    this.form.hidden = true;
  }
  edit(entry = null) {
    this.resetEditor();
    this.hideRevealed();
    this.editingId = entry?.id || null;
    document.getElementById('password-vault-editor-heading').textContent = entry ? 'Edit login' : 'Add login';
    document.getElementById('password-vault-website').value = entry?.website || '';
    document.getElementById('password-vault-username').value = entry?.username || '';
    const password = document.getElementById('password-vault-password');
    password.required = !entry;
    password.placeholder = entry ? 'Leave empty to keep the saved password' : 'Password';
    this.form.hidden = false;
    document.getElementById('password-vault-website').focus();
  }
  hideRevealed() {
    clearTimeout(this.revealTimer);
    this.list.querySelectorAll('.vault-revealed-password').forEach(input => {input.value = ''; input.remove();});
    this.list.querySelectorAll('[data-vault-show]').forEach(button => {button.textContent = 'Show'; button.setAttribute('aria-expanded', 'false');});
    this.revealedId = null;
    this.revealRequest = (this.revealRequest || 0) + 1;
  }
  render() {
    this.hideRevealed();
    this.list.replaceChildren();
    const query = this.search.value.trim().toLowerCase();
    const entries = this.entries.filter(entry => `${entry.website}\n${entry.username}`.toLowerCase().includes(query));
    if (!entries.length) {
      const empty = document.createElement('p');
      empty.textContent = this.entries.length ? 'No matching logins.' : 'No saved passwords yet. Add your first login below.';
      this.list.append(empty);
    }
    for (const entry of entries) {
      const row = document.createElement('article'); row.className = 'vault-login';
      const details = document.createElement('div'); details.className = 'vault-login-details';
      const website = document.createElement('strong'); website.textContent = entry.website;
      const username = document.createElement('span'); username.textContent = entry.username || 'No username';
      details.append(website, username);
      const actions = document.createElement('div'); actions.className = 'vault-login-actions';
      const action = (label, handler) => {
        const button = document.createElement('button'); button.type = 'button'; button.className = 'toolbar-btn';
        button.textContent = label; button.addEventListener('click', () => this.run(handler)); actions.append(button); return button;
      };
      const show = action('Show', async () => {
        if (this.revealedId === entry.id) {this.hideRevealed(); return;}
        this.hideRevealed();
        const epoch = this.epoch, request = this.revealRequest;
        const password = await window.electronAPI.invoke('password-vault-reveal', {id: entry.id});
        if (epoch !== this.epoch || request !== this.revealRequest || !this.dialog.open || !row.isConnected) return;
        const input = document.createElement('input'); input.type = 'text'; input.readOnly = true;
        input.className = 'vault-revealed-password'; input.autocomplete = 'off'; input.spellcheck = false;
        input.setAttribute('aria-label', 'Saved password'); input.value = password;
        row.append(input); this.revealedId = entry.id;
        show.textContent = 'Hide'; show.setAttribute('aria-expanded', 'true');
        this.revealTimer = setTimeout(() => this.hideRevealed(), 30000);
      });
      show.dataset.vaultShow = ''; show.setAttribute('aria-expanded', 'false');
      action('Copy', async () => {await window.electronAPI.invoke('password-vault-copy', {id: entry.id}); this.status('Password copied. Clipboard clears after 30 seconds.');});
      const fill = action('Fill page', async () => {
        const view = window.tabManager?.getActiveWebview();
        if (!view) throw new Error('Open the saved website in the selected tab first.');
        await window.electronAPI.invoke('password-vault-fill', {id: entry.id, webContentsId: view.getWebContentsId()});
        this.hide();
      });
      let matches = false;
      try {matches = new URL(window.tabManager?.getActiveTab()?.url).origin === entry.website;} catch {}
      fill.disabled = !matches;
      fill.title = matches ? 'Fill this page’s visible login form without clicking Sign in' : 'Open this exact website in the selected tab to fill this login';
      action('Edit', () => this.edit(entry));
      action('Delete', async () => {
        const epoch = this.epoch;
        const result = await window.electronAPI.invoke('password-vault-delete', {id: entry.id});
        if (epoch !== this.epoch || !this.dialog.open || !result.deleted) return;
        if (this.editingId === entry.id) this.resetEditor();
        this.entries = this.entries.filter(item => item.id !== entry.id); this.render(); this.status('Login deleted.');
      });
      row.append(details, actions); this.list.append(row);
    }
  }
  async run(action) {
    const epoch = this.epoch;
    try { await action(); } catch (error) {if (epoch === this.epoch && this.dialog.open) this.status(error.message || 'Could not update saved passwords.');}
  }
  async save() {
    if (this.saving) return;
    this.saving = true;
    const epoch = this.epoch;
    const button = document.getElementById('password-vault-save'); button.disabled = true;
    try {
      const entry = await window.electronAPI.invoke('password-vault-save', {
        id: this.editingId,
        website: document.getElementById('password-vault-website').value,
        username: document.getElementById('password-vault-username').value,
        password: document.getElementById('password-vault-password').value
      });
      if (epoch !== this.epoch || !this.dialog.open) return;
      this.entries = [...this.entries.filter(item => item.id !== entry.id), entry];
      this.resetEditor(); this.render(); this.status('Login saved securely.');
    } catch (error) {if (epoch === this.epoch && this.dialog.open) this.status(error.message || 'Could not save password.');}
    finally {this.saving = false; button.disabled = false;}
  }
  activeWebsite() {
    try {
      const tab = window.tabManager?.getActiveTab(), view = window.tabManager?.getActiveWebview();
      if (!tab || !view) return null;
      return {id: view.getWebContentsId(), website: new URL(tab.url).origin};
    } catch {return null;}
  }
  renderLoginBar() {
    const active = this.activeWebsite();
    const offer = active && this.loginOffers.get(active.id);
    const options = active && this.loginOptions.get(active.id);
    const matches = options && active && options.website === active.website ? options.logins : [];
    if (!active || this.dialog.open || (!offer && !matches.length)) {this.loginBar.hidden = true; return;}
    this.loginBar.hidden = false;
    const key = offer?.token || `${active.id}:${options.website}`;
    if (this.loginBarKey !== key) {document.getElementById('password-login-status').textContent = ''; this.loginBarKey = key;}
    document.getElementById('password-login-title').textContent = offer ? 'Save this password?' : 'Use a saved login?';
    document.getElementById('password-login-website').textContent = offer?.website || options.website;
    document.getElementById('password-login-username').textContent = offer ? (offer.username || 'No username') : (matches[0]?.username || 'No username');
    document.getElementById('password-login-save').hidden = !offer;
    document.getElementById('password-login-fill').hidden = !!offer;
    document.getElementById('password-login-save').disabled = !!this.loginBusy;
    document.getElementById('password-login-fill').disabled = !!this.loginBusy;
    document.getElementById('password-login-dismiss').disabled = !!this.loginBusy;
    const accounts = document.getElementById('password-login-account');
    const previous = accounts.value;
    accounts.replaceChildren(); accounts.hidden = !!offer || matches.length < 2;
    for (const login of matches) {
      const option = document.createElement('option'); option.value = login.id; option.textContent = `${login.username || 'No username'} · ••••••••`; accounts.append(option);
    }
    if (matches.some(login => login.id === previous)) accounts.value = previous;
    if (!offer && accounts.value) document.getElementById('password-login-username').textContent = matches.find(login => login.id === accounts.value)?.username || 'No username';
  }
  async saveLoginOffer() {
    if (this.loginBusy) return;
    const active = this.activeWebsite(), offer = this.loginOffers.get(active?.id);
    if (!offer) return;
    this.loginBusy = true; this.renderLoginBar();
    document.getElementById('password-login-status').textContent = 'Saving securely…';
    try {
      await window.electronAPI.invoke('password-login-save', {token: offer.token});
      if (this.loginOffers.get(active.id)?.token === offer.token) this.loginOffers.delete(active.id);
      this.loginOptions.delete(active.id);
      document.getElementById('password-login-status').textContent = '';
    } catch (error) {document.getElementById('password-login-status').textContent = error.message || 'Could not save this login.';}
    finally {this.loginBusy = false; this.renderLoginBar();}
  }
  async fillSuggestedLogin() {
    if (this.loginBusy) return;
    const active = this.activeWebsite(), id = document.getElementById('password-login-account').value;
    if (!active || !id) return;
    this.loginBusy = true; this.renderLoginBar();
    document.getElementById('password-login-status').textContent = 'Filling login…';
    try {
      await window.electronAPI.invoke('password-vault-fill', {id, webContentsId: active.id});
      this.loginOptions.delete(active.id);
      document.getElementById('password-login-status').textContent = '';
    } catch (error) {document.getElementById('password-login-status').textContent = error.message || 'Could not fill this login.';}
    finally {this.loginBusy = false; this.renderLoginBar();}
  }
  async dismissLoginOffer() {
    const active = this.activeWebsite(); if (!active) return;
    const offer = this.loginOffers.get(active.id);
    this.loginOffers.delete(active.id); this.loginOptions.delete(active.id);
    document.getElementById('password-login-status').textContent = '';
    this.renderLoginBar();
    if (offer) {try {await window.electronAPI.invoke('password-login-dismiss', {token: offer.token});} catch {}}
  }
}
