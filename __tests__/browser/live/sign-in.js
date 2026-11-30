import {Unverified, navigationFailure} from './support.js';

const accounts = 'https://accounts.google.com';
const login = `${accounts}/ServiceLogin?service=youtube&hl=en` +
  '&continue=https%3A%2F%2Fwww.youtube.com%2F';
const timeout = 15000;
const blocked = ['google-rejected', 'identifier-rejected', 'password-rejected',
  'browser-not-secure', 'verification-required', 'consent-required',
  'unexpected-origin'];

/** Runs in the page. Return fixed codes, not page content or URLs. */
export function signInState(step) {
  const {origin, pathname} = location;
  if (origin === 'https://www.youtube.com' && step === 'session') {
    return window.ytcfg?.get?.('LOGGED_IN') === true ? 'signed-in' : null;
  }
  if (step === 'session' && ['https://accounts.youtube.com',
    'https://www.google.com', 'https://accounts.google.co.uk'].includes(origin)) {
    // Google establishes service cookies before redirecting back to YouTube.
    // Wait for YouTube's signed-in state; never submit credentials here.
    return null;
  }
  if (origin === 'https://consent.youtube.com' ||
      origin === 'https://consent.google.com') return 'consent-required';
  if (origin !== 'https://accounts.google.com') return 'unexpected-origin';
  if (/\/(?:rejected|denied|disabled)(?:\/|$)/.test(pathname)) {
    const text = document.body?.innerText ?? '';
    if (/browser or app may not be secure/i.test(text)) {
      return 'browser-not-secure';
    }
    return 'google-rejected';
  }
  if (/\/challenge\/(?!pwd(?:\/|$))/.test(pathname) ||
      document.querySelector('#captcha, iframe[src*="recaptcha"]')) {
    return 'verification-required';
  }

  const email = document.querySelector('#identifierId');
  const password = document.querySelector(
    'input[name="Passwd"][type=password]');
  if (step === 'password' && email?.getAttribute('aria-invalid') === 'true') {
    return 'identifier-rejected';
  }
  if (step === 'session' && password?.getAttribute('aria-invalid') === 'true') {
    return 'password-rejected';
  }
  if (step === 'email' && email?.checkVisibility()) return 'ready';
  if (step === 'password' && /\/challenge\/pwd\/?$/.test(pathname) &&
      password?.checkVisibility()) return 'ready';
  return null;
}

async function expectState(page, step, expected) {
  const deadline = Date.now() + timeout;
  const value = await page.waitForFunction(signInState, {timeout}, step);
  try {
    let state = await value.jsonValue();
    if (state === 'google-rejected') {
      // Accounts changes its route before rendering the rejection message.
      // Allow the explanation to render; this does not resubmit credentials.
      const explanation = await page.waitForFunction(() =>
        location.origin === 'https://accounts.google.com' &&
        /browser or app may not be secure/i.test(
          document.body?.innerText ?? ''),
      {timeout: 4000}).catch(() => null);
      if (explanation) {
        await explanation.dispose();
        state = 'browser-not-secure';
      }
    }
    if (state !== expected) {
      const reason = blocked.includes(state) ? state : 'unexpected-state';
      throw new Unverified(`sign-in-${reason}`);
    }
  } finally {
    await value.dispose();
  }
  return Math.max(1, deadline - Date.now());
}

async function submit(page, step, selector, next, value) {
  const remaining = await expectState(page, step, 'ready');
  // Scope typing and clicking to handles in the Accounts document. Navigation
  // invalidates the handles rather than retargeting them to the next page.
  const input = await page.waitForSelector(selector,
    {visible: true, timeout: remaining});
  try {
    if (!await input.evaluate((element, passwordStep) => {
      const {origin, pathname} = element.ownerDocument.location;
      return element.isConnected && origin === 'https://accounts.google.com' &&
        (!passwordStep || /\/challenge\/pwd\/?$/.test(pathname));
    }, step === 'password')) {
      throw new Unverified('sign-in-unexpected-origin');
    }
    await input.type(value);
    if (!await input.evaluate((element, expected) => element.value === expected,
      value)) {
      throw new Unverified('sign-in-input-mismatch');
    }
    const button = await page.$(next);
    if (!button) throw new Unverified('sign-in-submit-unavailable');
    try {
      if (!await button.evaluate((element, field) => field.isConnected &&
          element.ownerDocument === field.ownerDocument &&
          element.ownerDocument.location.origin ===
            'https://accounts.google.com', input)) {
        throw new Unverified('sign-in-unexpected-origin');
      }
      // The Accounts form animates between steps. Submit from the input to
      // avoid a pointer click missing a moving Next button.
      await input.press('Enter');
    } finally {
      await button.dispose();
    }
  } finally {
    await input.dispose();
  }
}

export async function signInYouTube(browser, {email, password}) {
  let page;
  let stage = 'open';
  let navigationError;
  try {
    page = await browser.newPage();
    page.on('requestfailed', request => {
      if (request.isNavigationRequest() &&
          request.frame() === page.mainFrame()) {
        navigationError = navigationFailure(new Error(
          request.failure()?.errorText ?? ''));
      }
    });
    const response = await page.goto(login,
      {waitUntil: 'domcontentloaded', timeout});
    if (!response?.ok()) throw new Unverified('sign-in-page-unavailable');

    stage = 'email';
    await submit(page, stage, '#identifierId',
      '#identifierNext button, button#identifierNext', email);
    stage = 'password';
    await submit(page, stage, 'input[name="Passwd"][type=password]',
      '#passwordNext button, button#passwordNext', password);
    stage = 'session';
    await expectState(page, stage, 'signed-in');
  } catch (error) {
    if (navigationError) {
      throw new Unverified(`sign-in-${navigationError.message}`);
    }
    if (error instanceof Unverified) throw error;
    const reason = error?.name === 'TimeoutError' ? 'timeout' : 'failed';
    // Never expose automation errors from an authenticated page.
    throw new Unverified(`sign-in-${stage}-${reason}`);
  } finally {
    if (page && !page.isClosed()) {
      await page.close().catch(() => {
        throw new Unverified('sign-in-page-close-failed');
      });
    }
  }
}

/** Select only first-party, unpartitioned YouTube cookies for transfer. */
export function youTubeSessionCookies(cookies) {
  return cookies.filter(cookie => !cookie.partitionKey &&
    (cookie.domain.replace(/^\./, '') === 'youtube.com' ||
      cookie.domain.endsWith('.youtube.com'))).map(cookie => ({
    name: cookie.name, value: cookie.value, domain: cookie.domain,
    path: cookie.path, secure: cookie.secure, httpOnly: cookie.httpOnly,
    ...(cookie.sameSite ? {sameSite: cookie.sameSite} : {}),
    ...(cookie.expires > 0 ? {expires: cookie.expires} : {}),
  }));
}

export async function transferYouTubeSession(source, destination) {
  let page;
  try {
    const cookies = youTubeSessionCookies(await source.cookies());
    if (!cookies.length) throw new Unverified('sign-in-session-missing');
    await destination.setCookie(...cookies);
    page = await destination.newPage();
    const response = await page.goto('https://www.youtube.com/?hl=en',
      {waitUntil: 'domcontentloaded', timeout});
    if (!response?.ok()) throw new Unverified('sign-in-page-unavailable');
    await expectState(page, 'session', 'signed-in');
  } catch (error) {
    if (error instanceof Unverified) throw error;
    // Cookie errors can contain credentials; don't attach the original error.
    throw new Unverified('sign-in-session-transfer-failed');
  } finally {
    if (page && !page.isClosed()) {
      await page.close().catch(() => {
        throw new Unverified('sign-in-page-close-failed');
      });
    }
  }
}
