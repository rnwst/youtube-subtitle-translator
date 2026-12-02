import puppeteer from 'puppeteer';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import {build} from '../../scripts/build.js';

const browsers = new WeakMap();

export function browserName(browser) {
  return browsers.get(browser);
}

export function browserLabel(name) {
  return name === 'chromium' ? 'Chromium' : 'Firefox';
}

export async function buildFixtures(browser = 'chromium',
  label = 'translation', {live = false} = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'eld-browser-'));
  try {
    const production = path.join(directory, 'production');
    const development = path.join(directory, 'development');
    const variants = browser === 'chromium' && !live ?
      'production and development extensions' : 'production extension';
    console.log(`${browserLabel(browser)}: building ${variants} ` +
      '(temporary output).');
    // Suppress progress chatter, but preserve build warnings and errors.
    const log = () => {};
    await build(browser, false, production, false, log);
    if (browser === 'chromium' && !live) {
      await build(browser, false, development, true, log);
    } else if (browser === 'firefox' && !live) {
      // BiDi does not expose Firefox's MV2 background page as a target.
      // Stub only fetch, before the real background listeners start. Installing
      // it at startup also preserves the stub after an event-page restart.
      const background = path.join(production, 'background/main.js');
      await fs.writeFile(background,
        `(${stubTranslations.toString()})(${JSON.stringify(label)});\n` +
        await fs.readFile(background, 'utf8'));
    }
    return {directory, production, development};
  } catch (error) {
    await fs.rm(directory, {recursive: true, force: true});
    throw error;
  }
}

async function debuggingPort() {
  for (const port of [3000, 3001, 3002, 5173]) {
    const server = net.createServer();
    const available = await new Promise((resolve, reject) => {
      server.once('error', error => {
        if (error.code === 'EADDRINUSE') resolve(false);
        else reject(error);
      });
      server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
    });
    if (available) return port;
  }
  throw new Error('No free Firefox debug port (3000, 3001, 3002, or 5173)');
}

export function liveProxyOptions(value, firefox) {
  if (value === undefined) return {};
  // Require a bare HTTP authority and an explicit port (including port 80,
  // which URL.port would normalize away).
  const match = /^http:\/\/(?:\[[\da-f:.]+\]|[a-z\d.-]+):(\d+)$/i.exec(value);
  const port = Number(match?.[1]);
  const hostname = match && URL.canParse(value) ? new URL(value).hostname : '';
  const ipv6 = hostname.startsWith('[');
  const dnsName = hostname.replace(/\.$/, '');
  const validHost = ipv6 || (dnsName.length <= 253 && dnsName.split('.')
    .every(label => /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(label)));
  if (!validHost || !(port >= 1 && port <= 65535)) {
    throw new Error('YT_LIVE_PROXY_URL must be http://host:port ' +
      'with no credentials, path, query, or fragment.');
  }
  if (!firefox) {
    // Use a single proxy without a DIRECT fallback. Chromium's implicit
    // loopback bypass remains in effect, and CDP uses a pipe.
    return {args: [`--proxy-server=http://${hostname}:${port}`,
      '--disable-quic']};
  }
  const host = ipv6 ? hostname.slice(1, -1) : hostname;
  return {extraPrefsFirefox: {
    'network.proxy.type': 1,
    'network.proxy.http': host,
    'network.proxy.http_port': port,
    'network.proxy.ssl': host,
    'network.proxy.ssl_port': port,
    'network.proxy.no_proxies_on': 'localhost,127.0.0.1',
    'network.proxy.failover_direct': false,
    'network.http.http3.enable': false,
  }};
}

export async function launch(directory, name = 'chromium',
  {authenticate = false} = {}) {
  const firefox = name === 'firefox';
  const {args: proxyArgs = [], ...proxyOptions} = liveProxyOptions(
    process.env.YT_LIVE_PROXY_URL, firefox);
  const profile = await fs.mkdtemp(path.join(directory, 'profile-'));
  const executablePath = firefox ? process.env.FIREFOX_EXECUTABLE_PATH :
    process.env.PUPPETEER_EXECUTABLE_PATH;
  if (!firefox) {
    await fs.mkdir(path.join(profile, 'Default'));
    // Chromium 156 ignores runtime.reload() for unpacked extensions when this
    // preference is disabled. Never read or modify a user's browser profile.
    await fs.writeFile(path.join(profile, 'Default', 'Preferences'),
      JSON.stringify({extensions: {ui: {developer_mode: true}}}));
  }
  try {
    const browser = await puppeteer.launch({
      browser: firefox ? 'firefox' : 'chrome', userDataDir: profile,
      ...(firefox ? {debuggingPort: await debuggingPort(),
        // Firefox treats extension options pages as privileged documents.
        // Allow BiDi to exercise our settings in this disposable profile.
        env: {...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1'}} :
        {pipe: true, enableExtensions: true}),
      headless: process.env.BROWSER_HEADFUL !== '1',
      ...(executablePath ? {executablePath} : {}),
      ...proxyOptions,
      // Google rejects Chromium's explicit automation mode during sign-in.
      // Apply this only when authenticating the live test profile.
      ...(!firefox && authenticate ?
        {ignoreDefaultArgs: ['--enable-automation']} : {}),
      args: [...(!firefox && process.env.CI ? ['--no-sandbox'] : []),
        ...proxyArgs, ...(!firefox && authenticate ?
          ['--disable-blink-features=AutomationControlled'] : [])],
    });
    browsers.set(browser, name);
    return browser;
  } catch (cause) {
    await fs.rm(profile, {recursive: true, force: true});
    const browser = firefox ? 'firefox' : 'chrome';
    const variable = firefox ? 'FIREFOX_EXECUTABLE_PATH' :
      'PUPPETEER_EXECUTABLE_PATH';
    throw new Error(`Cannot launch ${name}. Run ` +
      `npx puppeteer browsers install ${browser}, or set ${variable} ` +
      'to a compatible executable.', {cause});
  }
}

export async function install(browser, directory, languages = ['de', 'pl']) {
  const id = await browser.installExtension(directory);
  // First installation opens the real options page in both browsers. Configure
  // learning languages explicitly: a new user's list is intentionally empty.
  const waiting = new AbortController();
  let optionsTarget;
  try {
    optionsTarget = await browser.waitForTarget(async target => {
      if (target.type() !== 'page') return false;
      if (browserName(browser) !== 'firefox') {
        return target.url().endsWith('/options/index.html');
      }
      // Firefox BiDi omits extension navigation events, leaving target.url()
      // at about:blank. Inspect the actual document instead.
      try {
        const page = await target.page();
        await page.waitForFunction(() =>
          location.pathname === '/options/index.html',
        {polling: 100, signal: waiting.signal});
        return true;
      } catch { return false; }
    });
  } finally {
    waiting.abort();
  }
  const optionsPage = await optionsTarget.page();
  await optionsPage.waitForFunction(() =>
    document.querySelector('#settings')?.disabled === false);
  if (languages.length) {
    await optionsPage.evaluate(learningLanguages => new Promise(resolve =>
      chrome.storage.local.set({learningLanguages}, resolve)), languages);
  }
  if (browserName(browser) === 'firefox') return {id, optionsPage};
  const target = await browser.waitForTarget(target =>
    target.type() === 'service_worker' &&
    target.url().startsWith(`chrome-extension://${id}/`));
  return {id, optionsPage, target, worker: await target.worker()};
}

/** Supply fake translation-server responses. The extension still sends real
 * messages to its background script and runs its normal translator functions.
 */
export async function translations(worker, label = 'translation') {
  await worker.evaluate(stubTranslations, label);
}

function stubTranslations(label) {
  globalThis.translationRequests = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    globalThis.translationRequests.push({url, body: init?.body});
    let response;
    if (url.startsWith('https://translate.googleapis.com/')) {
      response = [[[label]]];
    } else if (url === 'https://oneshot-free.www.deepl.com/v1/translate') {
      response = {translations: [{text: `<b>${label}</b> world`}]};
    } else {
      throw new Error(`Unexpected background request: ${url}`);
    }
    return new Response(JSON.stringify(response), {
      status: 200, headers: {'Content-Type': 'application/json'},
    });
  };
}
