const fs = require('node:fs/promises');
const path = require('node:path');
const {randomUUID} = require('node:crypto');

const MAX_FILE_BYTES = 12 * 1024 * 1024;
const MAX_ENTRIES = 1000;
const isId = value => /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const metadata = ({id, website, username, createdAt, updatedAt}) => ({id, website, username, createdAt, updatedAt});

function websiteOrigin(value) {
  const text = String(value || '').trim();
  if (!text || text.length > 2048) throw new Error('Enter a website, such as https://example.com.');
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(text) ? text : `https://${text}`);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || !url.hostname) throw new Error();
    return url.origin;
  } catch { throw new Error('Use an HTTP or HTTPS website without embedded credentials.'); }
}

// The encrypted file belongs to Orbit. No vault API is exposed to guest
// pages, browser tools or LLM sessions. Submitted logins require explicit consent.
class PasswordVault {
  constructor({directory, secureStorage, clipboard, platform = process.platform}) {
    this.file = path.join(directory, 'password-vault.json');
    this.secureStorage = secureStorage;
    this.clipboard = clipboard;
    this.platform = platform;
    this.pending = Promise.resolve();
    this.copied = null;
    this.copyTimer = null;
    this.suspended = false;
  }
  run(action) {
    const result = this.pending.then(action);
    this.pending = result.catch(() => {});
    return result;
  }
  async ensureEncryption() {
    const storage = this.secureStorage;
    let timer;
    if (!storage?.isAsyncEncryptionAvailable) throw new Error('Secure OS storage is unavailable. Passwords will not be saved without encryption.');
    this.encryptionReady ||= Promise.resolve(storage.isAsyncEncryptionAvailable()).catch(error => {this.encryptionReady = null; throw error;});
    let available;
    try {
      available = await Promise.race([this.encryptionReady, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('OS secure storage is still initializing. Allow Keychain access if macOS asks, then reopen Passwords to retry.')), 12000);
      })]);
    } finally {clearTimeout(timer);}
    if (!available) this.encryptionReady = null;
    if (!available
      || (this.platform === 'linux' && storage.getSelectedStorageBackend?.() === 'basic_text')) {
      throw new Error('Secure OS storage is unavailable. Passwords will not be saved without encryption.');
    }
  }
  async read() {
    await this.ensureEncryption();
    let raw;
    try {
      if ((await fs.stat(this.file)).size > MAX_FILE_BYTES) throw new Error('Vault is too large.');
      raw = await fs.readFile(this.file, 'utf8');
    } catch (error) { if (error.code === 'ENOENT') return []; throw new Error('Could not read the password vault. Its existing file has been kept.'); }
    try {
      const envelope = JSON.parse(raw);
      if (envelope.version !== 1 || typeof envelope.ciphertext !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(envelope.ciphertext)) throw new Error();
      const decrypted = await this.secureStorage.decryptStringAsync(Buffer.from(envelope.ciphertext, 'base64'));
      const data = JSON.parse(decrypted.result);
      if (data.version !== 1 || !Array.isArray(data.entries) || data.entries.length > MAX_ENTRIES) throw new Error();
      const ids = new Set();
      for (const entry of data.entries) {
        if (!isId(entry.id) || ids.has(entry.id) || websiteOrigin(entry.website) !== entry.website
          || typeof entry.username !== 'string' || entry.username.length > 512
          || typeof entry.password !== 'string' || !entry.password || entry.password.length > 4096
          || !Number.isFinite(Date.parse(entry.createdAt)) || !Number.isFinite(Date.parse(entry.updatedAt))) throw new Error();
        ids.add(entry.id);
      }
      if (decrypted.shouldReEncrypt) await this.write(data.entries);
      return data.entries;
    } catch { throw new Error('Could not decrypt the password vault. Allow OS secure-storage access and try again. The existing vault has not been replaced.'); }
  }
  async write(entries) {
    await this.ensureEncryption();
    let encrypted;
    try { encrypted = await this.secureStorage.encryptStringAsync(JSON.stringify({version: 1, entries})); }
    catch { throw new Error('Could not encrypt passwords. No changes were saved.'); }
    const contents = JSON.stringify({version: 1, ciphertext: encrypted.toString('base64')}) + '\n';
    if (Buffer.byteLength(contents) > MAX_FILE_BYTES) throw new Error('The password vault has reached its storage limit.');
    await fs.mkdir(path.dirname(this.file), {recursive: true, mode: 0o700});
    const temporary = `${this.file}.${randomUUID()}.tmp`;
    let handle;
    try {
      handle = await fs.open(temporary, 'wx', 0o600);
      await handle.writeFile(contents, 'utf8');
      await handle.sync();
      await handle.close(); handle = null;
      await fs.rename(temporary, this.file);
    } finally { await handle?.close(); await fs.rm(temporary, {force: true}); }
  }
  list() { return this.run(async () => (await this.read()).map(metadata)); }
  matches(website) {
    return this.run(async () => {
      // Ordinary login pages must not initialize Keychain on a fresh vault.
      try {await fs.access(this.file);} catch (error) {if (error.code === 'ENOENT') return []; throw error;}
      return (await this.read()).filter(entry => entry.website === website).map(metadata);
    });
  }
  saveSubmitted(value) {
    return this.run(async () => {
      const entries = await this.read();
      const website = websiteOrigin(value.website), username = value.username.trim();
      if (username.length > 512 || typeof value.password !== 'string' || !value.password || value.password.length > 4096) throw new Error('This login could not be saved.');
      const existing = entries.find(entry => entry.website === website && entry.username === username);
      if (!existing && entries.length >= MAX_ENTRIES) throw new Error('You can store up to 1,000 logins.');
      const now = new Date().toISOString();
      const record = {id: existing?.id || randomUUID(), website, username, password: value.password, createdAt: existing?.createdAt || now, updatedAt: now};
      await this.write(existing ? entries.map(entry => entry.id === existing.id ? record : entry) : [...entries, record]);
      return {updated: !!existing};
    });
  }
  save(value) {
    return this.run(async () => {
      const entries = await this.read();
      const existing = value?.id ? entries.find(entry => entry.id === value.id) : null;
      if (value?.id && !existing) throw new Error('This saved login no longer exists.');
      const website = websiteOrigin(value?.website);
      const username = String(value?.username || '').trim();
      if (username.length > 512) throw new Error('Username must be 512 characters or fewer.');
      const password = value?.password === '' || value?.password === undefined ? existing?.password : value.password;
      if (typeof password !== 'string' || !password || password.length > 4096) throw new Error('Enter a password of 1–4,096 characters.');
      if (entries.some(entry => entry.id !== existing?.id && entry.website === website && entry.username === username)) {
        throw new Error('A login for this website and username already exists. Edit that login instead.');
      }
      if (!existing && entries.length >= MAX_ENTRIES) throw new Error('You can store up to 1,000 logins.');
      const now = new Date().toISOString();
      const record = {id: existing?.id || randomUUID(), website, username, password, createdAt: existing?.createdAt || now, updatedAt: now};
      await this.write(existing ? entries.map(entry => entry.id === existing.id ? record : entry) : [...entries, record]);
      return metadata(record);
    });
  }
  reveal(id) {
    return this.run(async () => {
      const entry = (await this.read()).find(entry => entry.id === id);
      if (this.suspended) throw new Error('Unlock your device before revealing passwords.');
      if (!entry) throw new Error('This saved login no longer exists.');
      return entry.password;
    });
  }
  copy(id) {
    return this.run(async () => {
      const entry = (await this.read()).find(entry => entry.id === id);
      if (this.suspended) throw new Error('Unlock your device before copying passwords.');
      if (!entry) throw new Error('This saved login no longer exists.');
      clearTimeout(this.copyTimer);
      this.clipboard.writeText(entry.password);
      this.copied = entry.password;
      this.copyTimer = setTimeout(() => this.clearCopiedPassword(), 30000);
      this.copyTimer.unref?.();
      return {copied: true};
    });
  }
  fill(id, origin, fillPage) {
    return this.run(async () => {
      const entry = (await this.read()).find(entry => entry.id === id);
      if (this.suspended) throw new Error('Unlock your device before filling passwords.');
      if (!entry) throw new Error('This saved login no longer exists.');
      if (entry.website !== origin) throw new Error('This login belongs to a different website. Open its exact website before filling.');
      return fillPage({origin, username: entry.username, password: entry.password});
    });
  }
  delete(id) {
    return this.run(async () => {
      const entries = await this.read();
      if (!entries.some(entry => entry.id === id)) throw new Error('This saved login no longer exists.');
      await this.write(entries.filter(entry => entry.id !== id));
      this.clearCopiedPassword();
      return {deleted: true};
    });
  }
  clearCopiedPassword() {
    clearTimeout(this.copyTimer);
    if (this.copied !== null && this.clipboard.readText() === this.copied) this.clipboard.clear();
    this.copied = null;
  }
  suspend() { this.suspended = true; this.clearCopiedPassword(); }
  resume() { this.suspended = false; }
}
module.exports = {PasswordVault, websiteOrigin};
