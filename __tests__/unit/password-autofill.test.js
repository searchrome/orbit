const {fillLoginForm} = require('../../password-autofill');

describe('user-initiated login autofill', () => {
  const login = () => ({origin: location.origin, username: 'saved-user', password: 'saved-secret'});
  beforeEach(() => {
    document.body.innerHTML = '<form><input name="username" autocomplete="username"><input type="password" autocomplete="current-password"><button>Sign in</button></form>';
    jest.spyOn(HTMLInputElement.prototype, 'getClientRects').mockReturnValue([{}]);
    jest.spyOn(HTMLInputElement.prototype, 'getBoundingClientRect').mockReturnValue({width: 100, height: 20});
  });
  afterEach(() => jest.restoreAllMocks());
  test('fills the username and password with input events and does not submit', () => {
    const submitted = jest.fn(), changed = jest.fn();
    document.querySelector('form').addEventListener('submit', submitted);
    document.querySelector('input[type=password]').addEventListener('input', changed);
    expect(fillLoginForm(login())).toEqual({filled: true, usernameFilled: true});
    expect(document.querySelector('[name=username]').value).toBe('saved-user');
    expect(document.querySelector('[type=password]').value).toBe('saved-secret');
    expect(changed).toHaveBeenCalledTimes(1); expect(submitted).not.toHaveBeenCalled();
  });
  test('rechecks the document origin before changing any fields', () => {
    expect(() => fillLoginForm({...login(), origin: 'https://other.example'})).toThrow('page changed');
    expect(document.querySelector('[type=password]').value).toBe('');
  });
  test('does not fill registration password fields or hidden fields', () => {
    document.querySelector('[type=password]').autocomplete = 'section-account new-password';
    expect(() => fillLoginForm(login())).toThrow('No visible login');
    document.querySelector('[type=password]').autocomplete = 'current-password';
    document.querySelector('[type=password]').style.display = 'none';
    expect(() => fillLoginForm(login())).toThrow('No visible login');
  });
  test('rejects ambiguous login forms and leaves all inputs untouched', () => {
    document.body.insertAdjacentHTML('beforeend', '<form><input type="password" autocomplete="current-password"></form>');
    expect(() => fillLoginForm(login())).toThrow('More than one login form');
    expect([...document.querySelectorAll('input')].every(input => input.value === '')).toBe(true);
  });
  test('fills nested web-component fields and emits events across shadow boundaries', () => {
    document.body.innerHTML = '<login-dialog></login-dialog>';
    const host = document.querySelector('login-dialog');
    const outer = host.attachShadow({mode: 'open'});
    outer.innerHTML = '<form><login-fields></login-fields><button>Log in</button></form>';
    const inner = outer.querySelector('login-fields').attachShadow({mode: 'open'});
    inner.innerHTML = '<input autocomplete="username"><input type="password" autocomplete="current-password">';
    const changed = jest.fn(); host.addEventListener('input', changed);
    expect(fillLoginForm(login())).toEqual({filled: true, usernameFilled: true});
    expect(inner.querySelector('[type=password]').value).toBe('saved-secret');
    expect(inner.querySelector('input').value).toBe('saved-user');
    expect(changed).toHaveBeenCalledTimes(2);
  });
});
