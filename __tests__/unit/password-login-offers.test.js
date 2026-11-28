const PasswordLoginOffers = require('../../password-login-offers');

describe('submitted password consent', () => {
  let vault, offers, clock;
  const login = {username: 'alice', password: 'secret-from-site'};
  beforeEach(() => {vault = {saveSubmitted: jest.fn(async () => ({updated: false}))}; clock = Date.now(); offers = new PasswordLoginOffers(vault, () => clock);});
  afterEach(() => offers.clear());
  test('returns only metadata for a prompt and saves nothing until explicit approval', async () => {
    const prompt = offers.capture(1, 2, 'https://example.com', login);
    expect(JSON.stringify(prompt)).not.toContain(login.password);
    expect(vault.saveSubmitted).not.toHaveBeenCalled();
    await offers.save(1, prompt.token);
    expect(vault.saveSubmitted).toHaveBeenCalledWith({website: 'https://example.com', ...login});
    expect(offers.offers.size).toBe(0);
  });
  test('Not now drops the pending credential without writing it', () => {
    const prompt = offers.capture(1, 2, 'https://example.com', login);
    offers.discard(1, prompt.token);
    expect(offers.offers.size).toBe(0); expect(vault.saveSubmitted).not.toHaveBeenCalled();
  });
  test('another window cannot accept or discard a prompt', async () => {
    const prompt = offers.capture(1, 2, 'https://example.com', login);
    await expect(offers.save(9, prompt.token)).rejects.toThrow('expired');
    offers.discard(9, prompt.token);
    expect(offers.offers.has(prompt.token)).toBe(true);
  });
  test('stale offers expire and newer submissions replace old ones', async () => {
    const first = offers.capture(1, 2, 'https://example.com', login);
    const second = offers.capture(1, 2, 'https://example.com', {...login, password: 'new'});
    await expect(offers.save(1, first.token)).rejects.toThrow('expired');
    clock += 300001;
    await expect(offers.save(1, second.token)).rejects.toThrow('expired');
  });
  test('locking, closing a tab, or closing its window clears pending secrets', () => {
    offers.capture(1, 2, 'https://example.com', login); offers.clearTab(2); expect(offers.offers.size).toBe(0);
    offers.capture(1, 2, 'https://example.com', login); offers.clearOwner(1); expect(offers.offers.size).toBe(0);
    offers.capture(1, 2, 'https://example.com', login); offers.clear(); expect(offers.offers.size).toBe(0);
  });
});
