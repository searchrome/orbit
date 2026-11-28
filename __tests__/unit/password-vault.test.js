const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const {PasswordVault, websiteOrigin} = require('../../password-vault');

function storageFixture() {
  const key = crypto.randomBytes(32);
  return {
    isAsyncEncryptionAvailable: jest.fn(async () => true),
    encryptStringAsync: jest.fn(async value => {
      const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const body = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), body]);
    }),
    decryptStringAsync: jest.fn(async encrypted => {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, encrypted.subarray(0, 12));
      decipher.setAuthTag(encrypted.subarray(12, 28));
      return {result: Buffer.concat([decipher.update(encrypted.subarray(28)), decipher.final()]).toString('utf8'), shouldReEncrypt: false};
    })
  };
}

describe('encrypted per-profile password storage', () => {
  let directory, storage, clipboard, vault, copied;
  const login = {website: 'https://example.com/login?private=1', username: 'alice@example.com', password: ' private-password-123 '};
  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbit-passwords-'));
    storage = storageFixture(); copied = '';
    clipboard = {writeText: jest.fn(value => {copied = value;}), readText: jest.fn(() => copied), clear: jest.fn(() => {copied = '';})};
    vault = new PasswordVault({directory, secureStorage: storage, clipboard});
  });
  afterEach(async () => {vault.clearCopiedPassword(); await fs.rm(directory, {recursive: true, force: true});});
  test('encrypts the whole vault, lists metadata only, and retains logins across service restarts', async () => {
    const saved = await vault.save(login);
    const raw = await fs.readFile(vault.file, 'utf8');
    expect(raw).not.toContain('example.com'); expect(raw).not.toContain(login.password); expect(raw).not.toContain(login.username);
    expect(saved).toMatchObject({website: 'https://example.com', username: login.username});
    expect(saved.password).toBeUndefined();
    expect((await fs.stat(vault.file)).mode & 0o777).toBe(0o600);
    const reopened = new PasswordVault({directory, secureStorage: storage, clipboard});
    expect(await reopened.list()).toEqual([saved]);
    expect(await reopened.reveal(saved.id)).toBe(login.password);
  });
  test('keeps the password when editing metadata with a blank password, and replaces it only when supplied', async () => {
    const saved = await vault.save(login);
    await vault.save({...saved, username: 'bob', password: ''});
    expect(await vault.reveal(saved.id)).toBe(login.password);
    await vault.save({...saved, password: 'new-secret'});
    expect(await vault.reveal(saved.id)).toBe('new-secret');
  });
  test('rejects duplicates and missing logins without replacing stored data', async () => {
    const saved = await vault.save(login);
    await expect(vault.save({...login, password: 'overwrite'})).rejects.toThrow('already exists');
    await expect(vault.save({...login, id: crypto.randomUUID()})).rejects.toThrow('no longer exists');
    await expect(vault.reveal('../../private')).rejects.toThrow('no longer exists');
    expect(await vault.reveal(saved.id)).toBe(login.password);
  });
  test('refuses to save when OS encryption is unavailable or Linux uses basic_text', async () => {
    storage.isAsyncEncryptionAvailable.mockResolvedValue(false);
    await expect(vault.save(login)).rejects.toThrow('without encryption');
    await expect(fs.stat(vault.file)).rejects.toMatchObject({code: 'ENOENT'});
    storage.isAsyncEncryptionAvailable.mockResolvedValue(true);
    storage.getSelectedStorageBackend = () => 'basic_text';
    vault.platform = 'linux';
    await expect(vault.save(login)).rejects.toThrow('without encryption');
  });
  test('failed encryption and corrupt ciphertext never overwrite the existing vault', async () => {
    const saved = await vault.save(login);
    const before = await fs.readFile(vault.file, 'utf8');
    storage.encryptStringAsync.mockRejectedValueOnce(new Error('provider unavailable'));
    await expect(vault.save({...saved, password: 'replacement'})).rejects.toThrow('No changes were saved');
    expect(await fs.readFile(vault.file, 'utf8')).toBe(before);
    await fs.writeFile(vault.file, '{corrupt');
    await expect(vault.save({...login, username: 'second'})).rejects.toThrow('has not been replaced');
    expect(await fs.readFile(vault.file, 'utf8')).toBe('{corrupt');
  });
  test('two profiles cannot list or reveal each other’s saved logins', async () => {
    const saved = await vault.save(login);
    const other = new PasswordVault({directory: path.join(directory, 'other-profile'), secureStorage: storage, clipboard});
    expect(await other.list()).toEqual([]);
    await expect(other.reveal(saved.id)).rejects.toThrow('no longer exists');
  });
  test('fills only the exact saved origin and never sends credentials to another origin', async () => {
    const saved = await vault.save(login);
    const fill = jest.fn(async () => ({filled: true}));
    await expect(vault.fill(saved.id, 'https://other.example', fill)).rejects.toThrow('different website');
    expect(fill).not.toHaveBeenCalled();
    expect(await vault.fill(saved.id, 'https://example.com', fill)).toEqual({filled: true});
    expect(fill).toHaveBeenCalledWith({origin: 'https://example.com', username: login.username, password: login.password});
  });
  test('a stalled native encryption initializer returns a useful error and can recover on retry', async () => {
    let ready;
    storage.isAsyncEncryptionAvailable.mockImplementation(() => new Promise(resolve => {ready = resolve;}));
    jest.useFakeTimers();
    try {
      const result = vault.ensureEncryption();
      const check = expect(result).rejects.toThrow('still initializing');
      await jest.advanceTimersByTimeAsync(12000); await check;
      ready(true);
      await expect(vault.ensureEncryption()).resolves.toBeUndefined();
      expect(storage.isAsyncEncryptionAvailable).toHaveBeenCalledTimes(1);
    } finally {jest.useRealTimers();}
  });
  test('serializes simultaneous saves and deletes only the selected login', async () => {
    const [first, second] = await Promise.all([vault.save(login), vault.save({...login, username: 'second'})]);
    expect(await vault.list()).toHaveLength(2);
    await vault.delete(first.id);
    expect(await vault.list()).toEqual([second]);
  });
  test('an approved website submission updates the existing account instead of making duplicates', async () => {
    const saved = await vault.save(login);
    expect(await vault.saveSubmitted({...login, password: 'updated-by-consent'})).toEqual({updated: true});
    expect(await vault.list()).toHaveLength(1);
    expect(await vault.reveal(saved.id)).toBe('updated-by-consent');
    expect((await vault.matches('https://other.example'))).toEqual([]);
    expect((await vault.matches('https://example.com'))[0].password).toBeUndefined();
  });
  test('copies without returning a password and clears it after 30 seconds', async () => {
    const saved = await vault.save(login);
    jest.useFakeTimers();
    try {
      expect(await vault.copy(saved.id)).toEqual({copied: true});
      expect(copied).toBe(login.password);
      jest.advanceTimersByTime(30000);
      expect(copied).toBe('');
    } finally {jest.useRealTimers();}
  });
  test('clipboard cleanup leaves subsequent user clipboard contents intact', async () => {
    const saved = await vault.save(login);
    await vault.copy(saved.id);
    copied = 'another app’s clipboard contents';
    vault.clearCopiedPassword();
    expect(copied).toBe('another app’s clipboard contents');
    expect(clipboard.clear).not.toHaveBeenCalled();
  });
  test('screen locking clears copied passwords and prevents a pending reveal or copy from exposing one', async () => {
    const saved = await vault.save(login);
    await vault.copy(saved.id);
    vault.suspend();
    expect(copied).toBe('');
    await expect(vault.reveal(saved.id)).rejects.toThrow('Unlock your device');
    await expect(vault.copy(saved.id)).rejects.toThrow('Unlock your device');
    vault.resume();
    expect(await vault.reveal(saved.id)).toBe(login.password);
  });
  test.each(['javascript:alert(1)', 'file:///tmp/private', 'https://user:secret@example.com'])('rejects unsafe website values: %s', value => {
    expect(() => websiteOrigin(value)).toThrow();
  });
});
