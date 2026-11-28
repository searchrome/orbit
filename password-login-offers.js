const {randomUUID} = require('node:crypto');

// Unsaved credentials live only in main-process memory, never in the browser
// shell, chat messages, logs or a disk queue. Tokens are bound to their window.
class PasswordLoginOffers {
  constructor(vault, now = Date.now) {this.vault = vault; this.now = now; this.offers = new Map();}
  prune() {
    for (const [token, offer] of this.offers) if (offer.expiresAt <= this.now()) this.remove(token);
  }
  remove(token) {clearTimeout(this.offers.get(token)?.timer); this.offers.delete(token);}
  capture(ownerId, webContentsId, website, value) {
    this.prune();
    if (!value || typeof value.password !== 'string' || !value.password || value.password.length > 4096
      || typeof value.username !== 'string' || value.username.length > 512) return null;
    // Keep only the latest submission for each tab, with a small global bound.
    for (const [token, offer] of this.offers) if (offer.ownerId === ownerId && offer.webContentsId === webContentsId) this.remove(token);
    if (this.offers.size >= 100) this.remove(this.offers.keys().next().value);
    const token = randomUUID();
    const timer = setTimeout(() => this.remove(token), 300000); timer.unref?.();
    this.offers.set(token, {ownerId, webContentsId, website, username: value.username.trim(), password: value.password, expiresAt: this.now() + 300000, timer});
    return {token, webContentsId, website, username: value.username.trim()};
  }
  discard(ownerId, token) {
    if (this.offers.get(token)?.ownerId === ownerId) this.remove(token);
    return {discarded: true};
  }
  async save(ownerId, token) {
    this.prune();
    const offer = this.offers.get(token);
    if (!offer || offer.ownerId !== ownerId) throw new Error('This password offer expired. Submit the login again to save it.');
    const saved = await this.vault.saveSubmitted({website: offer.website, username: offer.username, password: offer.password});
    this.remove(token);
    return {saved: true, updated: saved.updated};
  }
  clearOwner(ownerId) {for (const [token, offer] of this.offers) if (offer.ownerId === ownerId) this.remove(token);}
  clearTab(webContentsId) {for (const [token, offer] of this.offers) if (offer.webContentsId === webContentsId) this.remove(token);}
  clear() {for (const token of this.offers.keys()) this.remove(token);}
}
module.exports = PasswordLoginOffers;
