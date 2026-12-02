import {describe, test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {runInNewContext} from 'node:vm';
import {browserTestArgs} from '../../scripts/test-browser.js';
import {liveProxyOptions} from './harness.js';
import {signInState, signInYouTube, youTubeSessionCookies,
  transferYouTubeSession} from './live/sign-in.js';
import {productionParsers, validateMetadata, validateNativeCaptions,
  validateTranscript, validatePlayer, nativeSourceSamples,
  readSubtitleRendering} from './contracts.js';
import {liveVideos, responseJSON, failure, Unverified, KnownLimitation,
  navigationFailure, nativeCaptionResponses, overallOutcome, translatorFailure}
  from './live/support.js';

describe('Shared contract checks', () => {
  test('browser runner opts into live checks only with live', () => {
    const offline = browserTestArgs([]);
    assert(offline.includes('__tests__/browser/chromium.test.mjs'));
    assert(offline.includes('__tests__/browser/firefox.test.mjs'));
    assert(!offline.some(arg => arg.includes('/live/')));
    const reporter = offline.find(arg => arg.startsWith('--test-reporter='));
    assert(reporter.endsWith('/scripts/browser-test-reporter.js'));
    const live = browserTestArgs(['firefox', 'live',
      '--test-name-pattern', 'metadata']);
    assert.deepEqual(live, ['--test', '--test-concurrency=1', reporter,
      '--test-name-pattern', 'metadata',
      '__tests__/browser/live/firefox.test.mjs']);
    assert(!live.includes('live'), 'Node must not receive the mode argument');
    assert.equal(browserTestArgs(['live']).filter(arg =>
      arg.endsWith('.test.mjs')).length, 2);
    for (const options of [
      ['--test-reporter=tap'], ['--test-reporter', 'tap'],
    ]) {
      const args = browserTestArgs(options);
      assert(!args.some(arg => arg.includes('browser-test-reporter.js')));
      assert(options.every(option => args.includes(option)));
    }
    assert.throws(() => browserTestArgs(['lve']), /Unknown/);
    assert.throws(() => browserTestArgs(['--live']), /Unknown/);
    assert.throws(() => browserTestArgs(['edge']), /Unknown/);
  });

  test('translator reports omit provider bodies and arbitrary error data',
    () => {
      const secret = 'private-token-and-response-data';
      assert.deepEqual(translatorFailure(new Error(
        `Received status code 401 from Bing Translate.\n${secret}`)),
      {outcome: 'unverified', reason: 'provider-http-401'});
      assert.deepEqual(translatorFailure(new Error(
        `Received status code 429 from DeepL. ${secret}`)),
      {outcome: 'unverified', reason: 'provider-http-429'});
      assert.deepEqual(translatorFailure({name: 'AssertionError',
        message: secret}),
      {outcome: 'incompatible', reason: 'translation-assertion-failed'});
      assert.deepEqual(translatorFailure(new Error(`https://example.com/${secret}`)),
        {outcome: 'unverified', reason: 'automation-failed'});
    });

  test('live video configuration rejects invalid selections', () => {
    assert.deepEqual(liveVideos('Z9PRhksKFqU:pl'),
      [{videoId: 'Z9PRhksKFqU', language: 'pl'}]);
    for (const value of ['', 'not-a-video', 'Z9PRhksKFqU:en',
      'Z9PRhksKFqU:pl,', 'Z9PRhksKFqU:pl:extra']) {
      assert.throws(() => liveVideos(value), /YT_LIVE_VIDEOS/);
    }
  });

  test('live HTTP proxy is optional and configured for each browser', () => {
    assert.deepEqual(liveProxyOptions(undefined, false), {});
    assert.deepEqual(liveProxyOptions(undefined, true), {});
    assert.deepEqual(liveProxyOptions('http://127.0.0.1:3128', false), {
      args: ['--proxy-server=http://127.0.0.1:3128', '--disable-quic'],
    });
    assert.deepEqual(liveProxyOptions('http://proxy.example:80', true), {
      extraPrefsFirefox: {
        'network.proxy.type': 1,
        'network.proxy.http': 'proxy.example',
        'network.proxy.http_port': 80,
        'network.proxy.ssl': 'proxy.example',
        'network.proxy.ssl_port': 80,
        'network.proxy.no_proxies_on': 'localhost,127.0.0.1',
        'network.proxy.failover_direct': false,
        'network.http.http3.enable': false,
      },
    });
  });

  test('live proxy rejects malformed URLs without logging their contents',
    () => {
      for (const value of ['', '127.0.0.1:3128', 'https://localhost:3128',
        'http://localhost', 'http://localhost:0', 'http://localhost:65536',
        'http://localhost:abc', 'http://localhost:3128/',
        'http://localhost:3128?query', 'http://localhost:3128#fragment',
        'http://user:do-not-log@localhost:3128', 'http://:3128',
        'http://invalid..host:3128', 'http://[bad]:3128',
        'http://localhost:3128\n']) {
        assert.throws(() => liveProxyOptions(value, false), error =>
          error.message.startsWith('YT_LIVE_PROXY_URL') &&
      !error.message.includes('do-not-log'));
      }
    });

  test('live sign-in recognizes only Google forms and a YouTube session',
    () => {
      const accounts = 'https://accounts.google.com';
      const state = (step, origin, pathname,
        {fields = [], signedIn, text = ''} = {}) =>
        runInNewContext(`(${signInState.toString()})(step)`, {
          step, location: {origin, pathname},
          window: {ytcfg: {get: key => key === 'LOGGED_IN' && signedIn}},
          document: {body: {innerText: text},
            querySelector: selector => fields.includes(selector) ?
              {checkVisibility: () => true, getAttribute: () => null} : null},
        });
      const password = {fields: ['input[name="Passwd"][type=password]']};
      assert.equal(state('email', accounts, '/v3/signin/identifier',
        {fields: ['#identifierId']}), 'ready');
      assert.equal(state('password', accounts, '/v3/signin/challenge/pwd',
        password), 'ready');
      assert.equal(state('password', 'https://example.com',
        '/v3/signin/challenge/pwd', password), 'unexpected-origin');
      assert.equal(state('session', accounts, '/v3/signin/challenge/totp'),
        'verification-required');
      assert.equal(state('password', accounts, '/v3/signin/rejected'),
        'google-rejected');
      assert.equal(state('password', accounts, '/v3/signin/rejected', {
        text: 'This browser or app may not be secure. do-not-log@example.com',
      }), 'browser-not-secure');
      assert.equal(state('session', 'https://www.youtube.com', '/'), null);
      assert.equal(state('session', 'https://www.youtube.com', '/',
        {signedIn: true}), 'signed-in');
      assert.equal(state('session', 'https://accounts.youtube.com', '/'), null);
      assert.equal(state('session', 'https://accounts.google.co.uk', '/'), null);
      assert.equal(state('password', 'https://accounts.youtube.com', '/',
        password), 'unexpected-origin');
    });

  test('live sign-in submits each form once and stops at verification',
    async () => {
      async function attempt(passwordState, sessionState) {
        const events = [];
        const harmlessError = {name: 'TimeoutError', message: 'do-not-log'};
        const states = {email: 'ready', password: passwordState,
          session: sessionState};
        const page = {
          on: () => {},
          goto: async url => ({ok: () => new URL(url).origin ===
          'https://accounts.google.com'}),
          waitForFunction: async (_fn, _opts, step) => {
            if (!states[step]) throw harmlessError;
            return {jsonValue: async () => states[step],
              dispose: async () => {}};
          },
          waitForSelector: async selector => ({evaluate: async () => true,
            type: async () => events.push(selector),
            press: async key => {
              assert.equal(key, 'Enter');
              events.push('submit');
            }, dispose: async () => {}}),
          $: async () => ({evaluate: async () => true,
            click: async () => events.push('submit'), dispose: async () => {}}),
          isClosed: () => false,
          close: async () => events.push('close'),
        };
        const result = await signInYouTube({newPage: async () => page},
          {email: 'test@example.com', password: 'placeholder'}).then(
          () => 'pass', error => failure(error).reason);
        return {result, events};
      }
      const email = ['#identifierId', 'submit'];
      const both = [...email, 'input[name="Passwd"][type=password]', 'submit'];
      assert.deepEqual(await attempt('ready', 'signed-in'),
        {result: 'pass', events: [...both, 'close']});
      assert.deepEqual(await attempt('verification-required'), {
        result: 'sign-in-verification-required', events: [...email, 'close'],
      });
      assert.deepEqual(await attempt('google-rejected'), {
        result: 'sign-in-google-rejected', events: [...email, 'close'],
      });
      assert.deepEqual(await attempt('browser-not-secure'), {
        result: 'sign-in-browser-not-secure', events: [...email, 'close'],
      });
      assert.deepEqual(await attempt('ready'), {
        result: 'sign-in-session-timeout', events: [...both, 'close'],
      });
    });

  test('sign-in reports failed redirects without exposing the navigation URL',
    async () => {
      let failed;
      let closed = false;
      const page = {
        on: (event, callback) => { failed = callback; },
        mainFrame: () => page,
        goto: async () => {
          const message = 'net::ERR_TUNNEL_CONNECTION_FAILED ' +
          'https://accounts.google.co.uk/?token=do-not-log';
          failed({isNavigationRequest: () => true, frame: () => page,
            failure: () => ({errorText: message})});
          throw new Error(message);
        },
        isClosed: () => false,
        close: async () => { closed = true; },
      };
      await assert.rejects(() => signInYouTube({newPage: async () => page},
        {email: 'test@example.com', password: 'placeholder'}), error => {
        assert.deepEqual(failure(error), {outcome: 'unverified',
          reason: 'sign-in-navigation-failed:' +
            'net::ERR_TUNNEL_CONNECTION_FAILED'});
        return true;
      });
      assert(closed);
    });

  test('session transfer selects only unpartitioned YouTube cookie data',
    () => {
      const cookie = {name: 'session', value: 'placeholder',
        domain: '.youtube.com',
        path: '/', secure: true, httpOnly: true, sameSite: 'None', expires: -1,
        size: 123, priority: 'High', sourceScheme: 'Secure'};
      assert.deepEqual(youTubeSessionCookies([cookie,
        {...cookie, domain: '.google.com'},
        {...cookie, domain: 'youtube.com.example.com'},
        {...cookie, partitionKey: {sourceOrigin: 'https://www.youtube.com'}},
      ]), [{name: 'session', value: 'placeholder', domain: '.youtube.com',
        path: '/', secure: true, httpOnly: true, sameSite: 'None'}]);
    });

  test('session transfer verifies the destination and sanitizes cookie errors',
    async () => {
      const source = {cookies: async () => [{domain: '.youtube.com',
        name: 'session', value: 'do-not-log', path: '/'}]};
      let closed = false;
      const page = {
        goto: async () => ({ok: () => true}),
        waitForFunction: async (fn, _options, step) => {
          assert.equal(fn, signInState);
          assert.equal(step, 'session');
          return {jsonValue: async () => 'signed-in', dispose: async () => {}};
        },
        isClosed: () => false,
        close: async () => { closed = true; },
      };
      await transferYouTubeSession(source, {setCookie: async () => {},
        newPage: async () => page});
      assert(closed);
      await assert.rejects(() => transferYouTubeSession(source, {
        setCookie: async () => { throw new Error('Cookie value: do-not-log'); },
      }), error => {
        assert.deepEqual(failure(error), {outcome: 'unverified',
          reason: 'sign-in-session-transfer-failed'});
        assert(!error.cause);
        return true;
      });
    });

  test('metadata rejects wrong video identity and missing fields', () => {
    const metadata = {videoDetails: {videoId: 'Z9PRhksKFqU'}, captions: {
      playerCaptionsTracklistRenderer: {captionTracks: [{languageCode: 'pl',
        baseUrl: 'https://www.youtube.com/api/timedtext?v=Z9PRhksKFqU'}]},
    }};
    assert.equal(validateMetadata(metadata, 'Z9PRhksKFqU', 'pl').length, 1);
    assert.throws(() => validateMetadata(metadata, 'other-video', 'pl'));
    assert.throws(() => validateMetadata(metadata, 'Z9PRhksKFqU', 'de'));
    metadata.captions.playerCaptionsTracklistRenderer.captionTracks[0].baseUrl =
    'https://example.com/?signed-secret=do-not-log';
    assert.throws(() => validateMetadata(metadata, 'Z9PRhksKFqU'), error =>
      !error.message.includes('do-not-log'));
  });

  test('caption contracts use the production parser and reject unusable JSON',
    async () => {
      const {parseCaptions} = await productionParsers();
      const data = {events: [{tStartMs: 1000, dDurationMs: 1500,
        segs: [{utf8: 'Real caption shape'}]}]};
      assert.equal(validateNativeCaptions(data, parseCaptions)[0].end, 2.5);
      for (const broken of [{}, {events: []}, {events: [{tStartMs: '1000',
        segs: [{utf8: 'Text'}]}]}, {events: [{tStartMs: 0, segs: {}}]}]) {
        assert.throws(() => validateNativeCaptions(broken, parseCaptions));
      }
    });

  test('saved transcript samples obey the same contract as live responses',
    async () => {
      const {parseTranscriptPanel} = await productionParsers();
      for (const language of ['pl', 'en']) {
        const data = JSON.parse(await fs.readFile(new URL(
          `../fixtures/panel-${language}.json`, import.meta.url), 'utf8'));
        const cues = validateTranscript(data, 'Z9PRhksKFqU',
          parseTranscriptPanel);
        assert(cues.length);
        assert.throws(() => validateTranscript(data, 'wrong-video',
          parseTranscriptPanel));
        delete data.frameworkUpdates;
        assert.throws(() => validateTranscript(data, 'Z9PRhksKFqU',
          parseTranscriptPanel));
      }
    });

  test('rendering evidence includes late source responses, not other tracks',
    async () => {
      const {parseCaptions} = await productionParsers();
      const videoId = 'abcdefghijk';
      const track = {languageCode: 'pl', baseUrl:
      `https://www.youtube.com/api/timedtext?v=${videoId}&lang=pl`};
      const source = {kind: 'native', videoId, lang: 'pl', status: 200,
        complete: true, body: JSON.stringify({events: [{tStartMs: 1000,
          dDurationMs: 1000, segs: [{utf8: 'Native source'}]}]})};
      const responses = [{...source, lang: 'en'}, {...source, translated: true},
        {...source, trackKind: 'asr'}, {...source, trackName: 'another-track'},
        {...source, videoId: 'another-video'}, {...source, status: 429},
        {...source, unreadable: true}, {...source, body: ''},
        {...source, complete: false}];
      assert.deepEqual(nativeSourceSamples(responses, videoId, track,
        parseCaptions), []);
      responses.push(source);
      assert.deepEqual(nativeSourceSamples(responses, videoId, track,
        parseCaptions), [{source: 'native',
        cues: [{start: 1, end: 2, text: 'Native source'}]}]);
    });

  test('rendering requires exact source text at the right time in one overlay',
    () => {
      const native = {source: 'native',
        cues: [{start: 10, end: 20, text: 'Native source'}]};
      const panel = {source: 'transcript',
        cues: [{start: 10, end: 20, text: 'Transcript formatting differs'}]};
      const state = (samples, {time = 12, text = 'Native source', count = 1,
        hidden = false, ad = false} = {}) =>
        runInNewContext(`(${readSubtitleRendering.toString()})(samples)`, {
          samples,
          document: {
            querySelector: () => ({matches: () => ad, querySelector: () => ({
              currentTime: time, duration: 100, readyState: 4, paused: true,
            })}),
            querySelectorAll: () => Array.from({length: count}, () => ({
              hidden, querySelector: () => ({textContent: text}),
            })),
          },
        });
      assert.equal(state([panel]).matched, false);
      assert.equal(state([native, panel]).matchedSource, 'native');
      assert.equal(state([native, panel]).matched, true);
      assert.equal(state([native, panel],
        {text: 'Transcript formatting differs'}).matchedSource, 'transcript');
      for (const change of [{time: 20}, {text: 'Wrong text'}, {count: 0},
        {count: 2}, {hidden: true}, {ad: true}]) {
        assert.equal(state([native, panel], change).matched, false);
      }
      assert(!JSON.stringify(state([native, panel])).includes('Native source'));
    });

  test('CC contract detects selector and state drift', () => {
    validatePlayer({player: true, video: true, cc: true, pressed: 'false'});
    assert.throws(() => validatePlayer({player: true, video: true, cc: false}));
    assert.throws(() => validatePlayer({player: true, video: true, cc: true,
      pressed: 'enabled'}));
  });

  test('unavailable live data is never successful compatibility evidence',
    () => {
      for (const response of [undefined, {status: 429}, {status: 403},
        {status: 500}, {status: 200, body: ''},
        {status: 200, unreadable: true}]) {
        assert.throws(() => responseJSON(response), error =>
          failure(error).outcome === 'unverified');
      }
      assert.throws(() => responseJSON({status: 200, body: '<new format>'}),
        error => failure(error).outcome === 'incompatible');
      assert.deepEqual(responseJSON({status: 200, body: '{"events":[]}'}),
        {events: []});
      assert.deepEqual(failure(new Unverified('rate-limited')),
        {outcome: 'unverified', reason: 'rate-limited'});
      assert(!JSON.stringify(failure(new Error('https://secret/?token=private')))
        .includes('private'));
      assert.deepEqual(failure(navigationFailure(new Error(
        'net::ERR_CONNECTION_RESET at https://secret/?token=private'))), {
        outcome: 'unverified',
        reason: 'navigation-failed:net::ERR_CONNECTION_RESET',
      });
    });

  test('only completed empty native 200 responses are a known limitation',
    () => {
      const empty = {status: 200, body: '', complete: true};
      assert.throws(() => nativeCaptionResponses([empty]), KnownLimitation);
      for (const responses of [[], [{...empty, unreadable: true}],
        [{...empty, complete: false}], [{...empty, body: ' '}],
        [empty, {status: 429}], [empty, {status: 500}]]) {
        assert.throws(() => nativeCaptionResponses(responses), Unverified);
      }
      const usable = {...empty, body: '{"events":[]}'};
      assert.deepEqual(nativeCaptionResponses([empty, usable]), [usable]);
    });

  test('known native limitations never excuse missing or failed live checks',
    () => {
      const report = outcomes => ({setup: 'pass', videos: [{
        checks: outcomes.map(outcome => ({outcome})),
      }]});
      assert.equal(overallOutcome(report(['pass', 'known-limitation']), 2),
        'pass-with-known-limitations');
      assert.equal(overallOutcome(report(['pass', 'pass']), 2), 'pass');
      assert.equal(overallOutcome(report(['known-limitation']), 2),
        'unverified');
      assert.equal(
        overallOutcome(report(['known-limitation', 'unverified']), 2),
        'unverified');
      const failed = report(['known-limitation', 'incompatible']);
      assert.equal(overallOutcome(failed, 2),
        'incompatible');
    });
});
