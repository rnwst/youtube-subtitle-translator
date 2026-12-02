import {after, before, test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {buildFixtures, launch, install, translations, browserName, browserLabel}
  from './harness.js';
import {fixture, watchURL} from './fixture.js';
import {productionParsers, readPlayerState, validatePlayer, validateMetadata,
  validateNativeCaptions, validateTranscript, nativeSourceSamples,
  readSubtitleRendering} from './contracts.js';
import {observePage, pageMetadata, responseJSON, until, clickNativeCC}
  from './live/support.js';

export let artifacts;
export let productionBrowser;
export const fixtureTranslation =
  'a deliberately long translation to exercise bubble edge clamping';

export function setup(browserName) {
  before(async () => {
    artifacts = await buildFixtures(browserName, fixtureTranslation);
    productionBrowser = await launch(artifacts.directory, browserName);
    console.log(`${browserLabel(browserName)} fixture tests — ` +
      await productionBrowser.version());
    const extension = await install(productionBrowser, artifacts.production);
    if (extension.worker) {
      await translations(extension.worker, fixtureTranslation);
    }
  }, {timeout: 120000});

  after(async () => {
    try {
      await productionBrowser?.close();
    } finally {
      if (artifacts) {
        await fs.rm(artifacts.directory, {recursive: true, force: true});
      }
    }
  });
}

export async function healthy(f) {
  validatePlayer(await f.page.evaluate(readPlayerState));
  assert.deepEqual(f.errors, []);
  assert(!f.logs.some(line => line.includes('Extension context invalidated')));
  const count = await f.page.$$eval('.subtitle-container',
    nodes => nodes.length);
  assert.equal(count, 1, 'Exactly one subtitle UI');
}

export function productionTests() {
  test('learning settings, unknown-language fallback and tab-local toggle',
    {timeout: 40000}, async t => {
      const browser = await launch(artifacts.directory,
        browserName(productionBrowser));
      t.after(() => browser.close());
      const {optionsPage} = await install(browser, artifacts.production, []);
      const stored = () => optionsPage.evaluate(() => new Promise(resolve =>
        chrome.storage.local.get('learningLanguages', data =>
          resolve(data.learningLanguages ?? []))));
      assert.deepEqual(await stored(), []);
      assert.equal(await optionsPage.$eval('#empty', node => node.hidden),
        false);
      const f = await fixture(browser, t);
      await f.open();
      await f.page.waitForFunction(() =>
        window.fixtureMessages.includes('VIDEO_METADATA'));
      assert.equal(await f.page.$('.caption-toggle'), null);
      assert.equal(f.requests.length, 0);

      async function clickSetting(selector) {
      // Firefox BiDi cannot activate or send mouse input to privileged pages.
      // Use extension tab activation and the real form/button event handlers.
        await optionsPage.evaluate(() => new Promise(resolve =>
          chrome.tabs.getCurrent(tab =>
            chrome.tabs.update(tab.id, {active: true}, () => resolve()))));
        await optionsPage.$eval(selector, button => button.click());
      }
      async function add(code, count) {
        await optionsPage.select('#language', code);
        await clickSetting('#add');
        await optionsPage.waitForFunction(count =>
          !document.querySelector('#settings').disabled &&
        document.querySelectorAll('#languages li').length === count, {}, count);
      }
      await add('pl', 1);
      await add('de', 2);
      await f.page.bringToFront();
      await f.mounted();
      assert.deepEqual(await stored(), ['pl', 'de']);
      await clickSetting('[aria-label="Move up: German"]');
      await optionsPage.waitForFunction(() =>
        document.querySelector('#languages li span')?.textContent === 'German');
      assert.deepEqual(await stored(), ['de', 'pl']);
      // BiDi omits extension-page navigation events, so observe the new form
      // instead of waiting for a browser navigation notification.
      await optionsPage.$eval('#settings', fieldset => {
        fieldset.disabled = true;
        location.reload();
      });
      await optionsPage.waitForFunction(() =>
        document.querySelector('#settings')?.disabled === false);
      assert.deepEqual(await stored(), ['de', 'pl']);

      await f.page.bringToFront();
      await f.mounted();
      const ccBefore = await f.page.$eval('.ytp-subtitles-button', node =>
        node.getAttribute('aria-pressed'));
      await f.page.click('.caption-toggle');
      await f.page.waitForFunction(() =>
        document.querySelector('.subtitle-container')?.hidden);
      assert.equal(await f.page.$eval('.caption-toggle', node =>
        node.getAttribute('aria-pressed')), 'false');
      assert.equal(await f.page.$eval('.ytp-subtitles-button', node =>
        node.getAttribute('aria-pressed')), ccBefore);

      await f.page.evaluate(() => {
        history.pushState({}, '', '/');
        document.dispatchEvent(new Event('yt-navigate-finish'));
      });
      await f.page.waitForFunction(() =>
        !document.querySelector('.caption-toggle'));
      await f.page.evaluate(url => {
        history.pushState({}, '', url);
        document.dispatchEvent(new Event('yt-navigate-finish'));
      }, watchURL);
      await f.page.waitForSelector('.caption-toggle');
      assert.equal(await f.page.$eval('.caption-toggle', node =>
        node.getAttribute('aria-pressed')), 'false');
      await f.page.waitForSelector('.subtitle-container');
      assert.equal(await f.page.$eval('.subtitle-container', node =>
        node.hidden), true);

      const other = await fixture(browser, t);
      await other.open();
      await other.mounted();
      assert.equal(await other.page.$eval('.caption-toggle', node =>
        node.getAttribute('aria-pressed')), 'true');
      const unknown = await fixture(browser, t, {language: 'pl',
        existingEnglish: true, unknownLanguage: true});
      await unknown.open();
      await unknown.mounted();
      assert(unknown.requests.some(request => request.lang === 'pl'));

      await clickSetting('[aria-label="Remove: Polish"]');
      await unknown.page.bringToFront();
      await unknown.page.waitForFunction(() =>
        !document.querySelector('.caption-toggle') &&
      !document.querySelector('.subtitle-container'));
      await clickSetting('[aria-label="Remove: German"]');
      await other.page.bringToFront();
      await other.page.waitForFunction(() =>
        !document.querySelector('.caption-toggle'));
      await f.page.bringToFront();
      await f.page.waitForFunction(() =>
        !document.querySelector('.caption-toggle'));
      await add('de', 1);
      await f.page.bringToFront();
      await f.page.waitForSelector('.caption-toggle');
      assert.equal(await f.page.$eval('.caption-toggle', node =>
        node.getAttribute('aria-pressed')), 'false');
      await f.page.click('.caption-toggle');
      await f.mounted();
      await healthy(f);
    });

  // Verify the live observer's browser APIs on controlled data too. Only the
  // explicit live entry points visit the real site.
  for (const panel of [false, true]) {
    test(`fixture observer contracts (transcript: ${panel})`, async t => {
      const f = await fixture(productionBrowser, t, panel ? {
        scenario: 'panel-empty', panel: true, language: 'pl',
        existingEnglish: true,
      } : {});
      const capture = await observePage(f.page);
      t.after(() => capture.close());
      await f.open();
      if (panel) {
      // The saved panel sample starts at 76s, unlike the native fixture at 0s.
        await f.page.$eval('video', video => video.currentTime = 89.8);
      }
      await f.mounted();
      const videoId = new URL(watchURL).searchParams.get('v');
      validateMetadata(await f.page.evaluate(pageMetadata, videoId), videoId);
      const entry = await until(() => capture.responses.find(entry =>
        entry.kind === (panel ? 'panel' : 'native') && entry.complete &&
        entry.status === 200 && entry.body), 5000);
      const data = responseJSON(entry);
      const parsers = await productionParsers();
      if (panel) {
        validateTranscript(data, videoId, parsers.parseTranscriptPanel);
        assert(entry.params,
          'Capture the real POST track-selection parameters');
      } else validateNativeCaptions(data, parsers.parseCaptions);
      assert(await f.page.evaluate(() =>
        window.__eldLive.messages.VIDEO_METADATA > 0));
      assert(!JSON.stringify(capture.summary()).includes('signature'));
      assert(!JSON.stringify(capture.summary()).includes('body'));
      await healthy(f);
    });
  }

  test('fixture rendering detects source captions arriving after transcripts',
    async t => {
      const f = await fixture(productionBrowser, t, {
        scenario: 'fresh-signature', language: 'pl', panel: true,
        existingEnglish: true, delayedSource: true});
      const capture = await observePage(f.page);
      t.after(() => capture.close());
      const parsers = await productionParsers();
      await f.open();
      const videoId = new URL(watchURL).searchParams.get('v');
      const metadata = await until(() =>
        f.page.evaluate(pageMetadata, videoId));
      const track = validateMetadata(metadata, videoId, 'pl')[0];
      assert(await until(() => capture.responses.some(entry =>
        entry.kind === 'native' && entry.complete && entry.lang === 'en')));
      const sources = () => nativeSourceSamples(capture.responses, videoId,
        track, parsers.parseCaptions);
      assert.deepEqual(sources(), [], 'Only the other language has arrived');

      // Reproduce the live suite obtaining transcript evidence while the native
      // source request is pending. The extension will use native timing.
      await f.page.evaluate(params => fetch('/youtubei/v1/get_panel', {
        method: 'POST', body: JSON.stringify({params}),
      }).then(response => response.text()).then(() => {}),
      parsers.encodePanelParams(videoId, '.pl'));
      const panel = await until(() => capture.responses.find(entry =>
        entry.kind === 'panel' && entry.complete));
      const transcript = {source: 'transcript', cues: validateTranscript(
        responseJSON(panel), videoId, parsers.parseTranscriptPanel)};
      assert.deepEqual(sources(), []);
      f.releaseSource();
      await f.mounted();
      await f.page.$eval('video', video => {
        video.currentTime = 12;
        video.dispatchEvent(new Event('seeking'));
      });
      assert(await until(() => sources().length));
      assert.equal((await f.page.evaluate(readSubtitleRendering,
        [transcript])).matched, false,
      'A frozen transcript-only reference rejects correct native rendering');
      assert(await until(() => f.page.evaluate(readSubtitleRendering,
        [...sources(), transcript]).then(state =>
        state.matched && state.matchedSource === 'native')));
      await healthy(f);
    });

  test('fixture CC checks detect a transient trusted state change', async t => {
    const f = await fixture(productionBrowser, t);
    const capture = await observePage(f.page);
    t.after(() => capture.close());
    await f.open();
    await f.mounted();
    await f.page.evaluate(() => {
      const button = document.querySelector('.ytp-subtitles-button');
      // Model YouTube enabling CC, then resetting it after an empty response.
      button.addEventListener('click', () => {
        button.setAttribute('aria-pressed', 'false');
      }, {once: true});
    });
    await clickNativeCC(f.page);
    assert.equal(await f.page.$eval('.ytp-subtitles-button', button =>
      button.getAttribute('aria-pressed')), 'false');
    await healthy(f);
  });

  test('fixture controls reject a late consent lightbox', async t => {
    const f = await fixture(productionBrowser, t);
    const capture = await observePage(f.page);
    t.after(() => capture.close());
    await f.open();
    await f.mounted();
    await f.page.evaluate(() => {
      const dialog = document.createElement('ytd-consent-bump-v2-lightbox');
      dialog.style.cssText =
      'position:fixed;inset:0;z-index:999999;background:#fff';
      const button = document.createElement('button');
      button.textContent = 'Reject all';
      button.addEventListener('click', event => {
        window.rejectedConsent = event.isTrusted;
        // YouTube retains the outer custom element after closing the dialog.
        button.style.display = 'none';
        dialog.style.cssText = '';
        // Player startup can change CC while the test is dismissing consent.
        document.querySelector('.ytp-subtitles-button')
          .setAttribute('aria-pressed', 'true');
      });
      dialog.append(button);
      document.body.append(dialog);
    });
    await clickNativeCC(f.page);
    assert.equal(await f.page.evaluate(() => window.rejectedConsent), true);
    assert.equal(await f.page.evaluate(() => window.__eldLive.ccBefore),
      'true');
    assert.equal(await f.page.$eval('.ytp-subtitles-button', button =>
      button.getAttribute('aria-pressed')), 'false');
    await healthy(f);
  });

  test('production startup races use native responses', {concurrency: 3},
    async t => {
      await Promise.all(['normal', 'late-metadata', 'early-metadata',
        'late-caption-metadata', 'player-snapshot', 'cached-native',
        'late-controls', 'tokenless', 'fresh-signature',
        'synchronous-abort'].map(scenario =>
        t.test(scenario, {timeout: 20000}, async t => {
          const f = await fixture(productionBrowser, t, {scenario});
          await f.open();
          await f.mounted();
          await healthy(f);
          assert.equal(f.documents(), 1, 'Production must not reload the page');
          assert(f.requests.length > 0);
          const messages = await f.page.evaluate(() => window.fixtureMessages);
          assert(messages.includes('CAPTION_REQUEST'));
          assert(messages.includes('CAPTION_RESPONSE'));
          if (scenario === 'tokenless') {
            assert(f.requests.every(request => !request.pot));
          }
          if (scenario === 'cached-native') {
            assert.equal(f.requests.length, 1,
              'Reuse the early native response');
          }
          if (scenario === 'fresh-signature') {
            assert(f.requests.every(request => request.signature === 'fresh'));
            assert(f.requests.some(request => request.lang === 'en'));
            assert(f.requests.some(request => request.lang === 'de'));
          }
        })));
    });

  test('a trusted manual CC click recovers after the startup deadline',
    {timeout: 40000}, async t => {
      const f = await fixture(productionBrowser, t, {scenario: 'late-manual'});
      await f.open();
      await f.startupFailed;
      assert.equal(await f.page.$('.subtitle-container'), null);
      await f.page.evaluate(() => window.manualRecovery = true);
      if (await f.page.$eval('.ytp-subtitles-button', button =>
        button.getAttribute('aria-pressed') === 'true')) {
        await f.page.click('.ytp-subtitles-button');
      }
      await f.page.click('.ytp-subtitles-button');
      await f.mounted();
      assert(f.requests.some(request => request.manual === '1'));
      await healthy(f);
    });

  for (const scenario of ['panel-empty', 'panel-timeout']) {
    test(`${scenario} renders interactive Polish and English panel captions`,
      {timeout: 40000}, async t => {
        const f = await fixture(productionBrowser, t, {scenario, panel: true,
          language: 'pl', existingEnglish: true});
        await f.open();
        await f.page.evaluate(() => {
          document.querySelector('video').currentTime = 89.8;
        });
        await f.page.waitForFunction(() =>
          document.querySelector('.translated-subtitle')?.textContent ===
          'I really like riding a bike.', {timeout: 35000});
        assert.equal(await f.page.$eval('.original-subtitle', n =>
          n.textContent),
        'Ja bardzo lubię jeździć na rowerze.');
        await f.page.$eval('.subtitle-word', button => button.click());
        await f.page.waitForFunction(expected => expected ===
          document.querySelector('.translation-bubble')?.textContent,
        {}, fixtureTranslation);
        assert.equal(f.panelRequests.length, 2);
        assert.equal(await f.page.$eval('.ytp-subtitles-button', button =>
          button.getAttribute('aria-pressed')), 'false');
        await healthy(f);
        await f.page.evaluate(() => {
          document.dispatchEvent(new Event('yt-navigate-start'));
        });
        await f.page.waitForFunction(() =>
          !document.querySelector('.subtitle-container'));
      });
  }

  test('native captions bypass the available panel fallback', async t => {
    const f = await fixture(productionBrowser, t, {panel: true,
      existingEnglish: true});
    await f.open();
    await f.mounted();
    await f.page.waitForFunction(() =>
      document.querySelector('.translated-subtitle')?.textContent ===
      'Hello world');
    assert.equal(f.panelRequests.length, 0);
    await healthy(f);
  });

  for (const panelEnglishStatus of [200, 500]) {
    test(`native source survives English fallback ${panelEnglishStatus}`,
      async t => {
        const f = await fixture(productionBrowser, t, {panel: true,
          existingEnglish: true, emptyEnglish: true, panelEnglishStatus});
        await f.open();
        await f.mounted();
        await f.page.evaluate(() => {
          document.querySelector('video').currentTime = 89.8;
          document.querySelector('video')
            .dispatchEvent(new Event('timeupdate'));
        });
        if (panelEnglishStatus === 200) {
          await f.page.waitForFunction(() =>
            document.querySelector('.translated-subtitle')?.textContent ===
            'I really like riding a bike.');
        } else {
          await f.page.waitForFunction(() => window.fixtureMessages
            .includes('TRANSCRIPT_PANEL_RESPONSE'));
        }
        assert.equal(f.panelRequests.length, 1);
        assert(Buffer.from(f.panelRequests[0].params, 'base64')
          .includes('.en'));
        // Return to the native fixture's timeline to exercise the source UI.
        await f.page.evaluate(() => {
          document.querySelector('video').currentTime = 1;
          document.querySelector('video')
            .dispatchEvent(new Event('timeupdate'));
        });
        await f.mounted();
        await healthy(f);
      });
  }

  test('panel 429 remains bounded across repeated startup events',
    {timeout: 18000}, async t => {
      const f = await fixture(productionBrowser, t, {scenario: 'panel-empty',
        panel: true, language: 'pl', existingEnglish: true, panelStatus: 429});
      await f.open();
      await f.page.waitForFunction(() => window.fixtureMessages
        .includes('TRANSCRIPT_PANEL_RESPONSE'));
      for (let i = 0; i < 3; i++) {
        await f.page.evaluate(() => {
          document.dispatchEvent(new Event('playing'));
        });
        await f.page.evaluate(() => new Promise(r => setTimeout(r, 300)));
      }
      assert.equal(f.panelRequests.length, 1);
      assert.equal(await f.page.$('.subtitle-container'), null);
      assert.deepEqual(f.errors, []);
    });

  test('navigation cancels a pending panel and prevents a stale overlay',
    {timeout: 18000}, async t => {
      const f = await fixture(productionBrowser, t, {scenario: 'panel-empty',
        panel: true, language: 'pl', panelDelayed: true});
      await f.open();
      await f.page.waitForFunction(() => window.fixtureMessages
        .includes('TRANSCRIPT_PANEL_REQUEST'));
      await f.page.evaluate(() => {
        document.dispatchEvent(new Event('yt-navigate-start'));
        history.pushState({}, '', '/');
        document.dispatchEvent(new Event('yt-navigate-finish'));
      });
      f.releasePanel();
      await f.page.waitForFunction(() => window.fixtureMessages
        .includes('TRANSCRIPT_PANEL_CANCEL'));
      assert.equal(await f.page.$('.subtitle-container'), null);
      assert.equal(f.panelRequests.length, 1);
      assert.deepEqual(f.errors, []);
    });

  for (const scenario of ['early-empty-native', 'early-reopened-native']) {
    test(`native CC-on startup recovers: ${scenario}`, {timeout: 18000},
      async t => {
        const f = await fixture(productionBrowser, t,
          {initialOn: true, scenario});
        await f.open();
        assert.equal(await f.page.evaluate(() => window.earlyReadyState),
          'loading', 'Native CC must request before isolated document_end');
        await f.mounted();
        assert.equal(await f.page.$eval('.ytp-subtitles-button', button =>
          button.getAttribute('aria-pressed')), 'true');
        assert.equal(f.requests.length, 2,
          'One early request, one fresh reload');
        if (scenario === 'early-empty-native') {
          assert(!f.requests[0].pot);
          assert(f.requests[1].pot);
        } else {
          assert.equal(await f.page.evaluate(() => window.reopenAbortEvents), 0,
            'The bridge must not fabricate native abort events');
        }
        await healthy(f);
      });
  }

  test('native CC-on pending startup is not cancelled or clicked', async t => {
    const f = await fixture(productionBrowser, t,
      {initialOn: true, delayed: true});
    await f.open();
    await f.page.waitForFunction(() =>
      window.fixtureMessages.includes('CAPTION_STATE_REQUEST'));
    await f.page.evaluate(() =>
      new Promise(resolve => setTimeout(resolve, 2500)));
    assert.equal(await f.page.evaluate(() => window.captionClicks), 0);
    f.release();
    await f.mounted();
    assert.equal(f.requests.length, 1);
    assert.equal(await f.page.evaluate(() => window.captionClicks), 0);
    assert.equal(await f.page.$eval('.ytp-subtitles-button', button =>
      button.getAttribute('aria-pressed')), 'true');
    await healthy(f);
  });

  for (const options of [
    {language: 'en'},
    {language: 'de', audioLanguage: 'en-GB'},
  ]) {
    const language = options.audioLanguage ?? options.language;
    test(`English source (${language}) skips overlay and acquisition`,
      async t => {
        const f = await fixture(productionBrowser, t, options);
        await f.open();
        await f.page.waitForFunction(() =>
          window.fixtureMessages.includes('VIDEO_METADATA'));
        assert.equal(await f.page.$('.subtitle-container'), null);
        assert.deepEqual(f.requests, []);
        assert(!await f.page.evaluate(() =>
          window.fixtureMessages.includes('CAPTION_STATE_REQUEST')));
        await f.page.click('.ytp-subtitles-button');
        await f.page.waitForFunction(() =>
          window.fixtureMessages.includes('CAPTION_RESPONSE'));
        assert.equal(await f.page.$eval('.ytp-subtitles-button', button =>
          button.getAttribute('aria-pressed')), 'true');
        assert.equal(await f.page.$('.subtitle-container'), null);
        assert(!await f.page.evaluate(() =>
          window.fixtureMessages.includes('CAPTION_STATE_REQUEST')));
      });
  }

  test('playback, seek, SPA navigation, and bubble geometry', async t => {
    const f = await fixture(productionBrowser, t);
    const {page} = f;
    await f.open();
    await f.mounted();
    for (const edge of ['first', 'last']) {
      await page.$eval(`.subtitle-word:${edge}-of-type`, button => {
        button.click();
      });
      await page.waitForFunction(expected =>
        document.querySelector('.translation-bubble')?.textContent ===
        expected, {}, fixtureTranslation);
      const geometry = await page.evaluate(() => {
        const bubble = document.querySelector('.translation-bubble');
        return {bubble: bubble.getBoundingClientRect().toJSON(),
          word: document.querySelector('.selected').getBoundingClientRect()
            .toJSON(),
          container: document.querySelector('.subtitle-container')
            .getBoundingClientRect().toJSON(),
          color: getComputedStyle(bubble).color,
          backdrop: getComputedStyle(bubble).backdropFilter,
          mask: getComputedStyle(bubble).maskImage};
      });
      assert.equal(geometry.color, 'rgb(238, 238, 238)');
      assert.match(geometry.backdrop, /blur/);
      assert.match(geometry.mask, /conic-gradient/);
      assert(geometry.bubble.left >= geometry.container.left - 1);
      assert(geometry.bubble.right <= geometry.container.right + 1);
      assert(geometry.bubble.bottom < geometry.word.top);
      const margin = edge === 'first' ?
        geometry.bubble.left - geometry.container.left :
        geometry.container.right - geometry.bubble.right;
      assert(margin < 12,
        'The wide bubble must actually exercise edge clamping');
    }
    await page.setViewport({width: 480, height: 600});
    await page.waitForFunction(() => {
      const bubble = document.querySelector('.translation-bubble')
        .getBoundingClientRect();
      const container = document.querySelector('.subtitle-container')
        .getBoundingClientRect();
      return bubble.left >= container.left - 1 &&
      bubble.right <= container.right + 1;
    });
    await page.focus('.subtitle-word:last-of-type');
    await page.keyboard.press('Escape');
    assert(await page.$eval('.translation-bubble', bubble => bubble.hidden));
    // Set the video's time and send playback events without downloading media.
    await page.evaluate(() => {
      const video = document.querySelector('video');
      video.currentTime = 12;
      video.dispatchEvent(new Event('play'));
      video.dispatchEvent(new Event('timeupdate'));
    });
    await page.waitForFunction(() =>
      document.querySelector('.original-subtitle')?.textContent ===
      'Zweite Zeile');
    await page.evaluate(() => {
      document.querySelector('video').currentTime = 9;
      document.querySelector('video').dispatchEvent(new Event('seeked'));
    });
    await page.waitForSelector('.subtitle-word:nth-of-type(3)');
    await page.evaluate(() => {
      history.pushState({}, '', '/');
      document.dispatchEvent(new Event('yt-navigate-finish'));
    });
    await page.waitForFunction(() =>
      !document.querySelector('.subtitle-container'));
    await page.evaluate(url => {
      history.pushState({}, '', url);
      document.dispatchEvent(new Event('yt-navigate-finish'));
    }, watchURL);
    await f.mounted();
    await healthy(f);
  });

  test('trusted native CC toggles stay independent after mounting', async t => {
    const f = await fixture(productionBrowser, t, {initialOn: true});
    await f.open();
    await f.mounted();
    const nativeState = () => f.page.$eval('.ytp-subtitles-button', button =>
      button.getAttribute('aria-pressed'));
    assert.equal(await nativeState(), 'true', 'Initial native-on is preserved');
    for (const expected of ['false', 'true']) {
      await f.page.click('.ytp-subtitles-button');
      assert.equal(await nativeState(), expected);
      const visible = await f.page.$eval('.ytp-caption-window-container',
        node =>
          !node.hidden && getComputedStyle(node).display !== 'none' &&
      getComputedStyle(node).visibility === 'visible');
      assert.equal(visible, expected === 'true');
      await healthy(f);
    }
    assert.equal(await f.page.evaluate(() => window.trustedClicks.length), 2);
  });

  test('English captions appear below the source-language captions',
    {timeout: 15000}, async t => {
      const f = await fixture(productionBrowser, t, {translatable: true});
      await f.open();
      await f.mounted();
      await f.page.waitForFunction(() =>
        document.querySelector('.translated-subtitle')?.textContent ===
        'Hello world');
      const lines = await f.page.evaluate(() => {
        const original = document.querySelector('.original-subtitle');
        const translated = document.querySelector('.translated-subtitle');
        return {original: original.textContent,
          sourceBottom: original.getBoundingClientRect().bottom,
          englishTop: translated.getBoundingClientRect().top};
      });
      assert.match(lines.original, /^Hallo Welt/);
      assert(lines.englishTop >= lines.sourceBottom);
      assert.equal(
        f.requests.filter(request => request.tlang === 'en').length, 1,
      );
      await healthy(f);
    });

  for (const englishStatus of [200, 429]) {
    test(`existing English track is fetched directly (${englishStatus})`,
      {timeout: 15000}, async t => {
        const f = await fixture(productionBrowser, t,
          {existingEnglish: true, translatable: true, englishStatus});
        await f.open();
        await f.mounted();
        if (englishStatus === 200) {
          await f.page.waitForFunction(() =>
            document.querySelector('.translated-subtitle')?.textContent ===
            'Hello world');
        } else await f.translationFailed;
        assert.equal(f.requests.filter(r => r.lang === 'en-GB').length, 1);
        assert(f.requests.every(r => !r.tlang));
        await healthy(f);
      });
  }

  test('ads defer acquisition and replaced media drives captions',
    {timeout: 15000}, async t => {
      const f = await fixture(productionBrowser, t, {adStartup: 3500});
      await f.open();
      await f.page.evaluate(() =>
        new Promise(resolve => setTimeout(resolve, 2000)));
      assert.equal(await f.page.evaluate(() => window.captionClicks), 0);
      assert(f.requests.every(r => r.v === 'advertisement'));
      await f.mounted();
      assert.equal(await f.page.$eval('.original-subtitle', node =>
        node.textContent), 'Zweite Zeile', 'Use the new video clock');
      assert(await f.page.evaluate(() => !window.adVideo.isConnected));
      const nativeHidden = await f.page.$eval('.ytp-caption-window-container',
        node => node.hidden);
      await f.page.evaluate(() => {
        document.querySelector('#movie_player').classList.add('ad-showing');
      });
      await f.page.waitForFunction(() =>
        document.querySelector('.subtitle-container')?.hidden);
      assert.equal(await f.page.$eval('.subtitle-container', node =>
        getComputedStyle(node).display), 'none');
      assert.equal(await f.page.$eval('.ytp-caption-window-container', node =>
        node.hidden), nativeHidden, 'Native captions must remain untouched');
      await f.page.evaluate(() => {
        const video = document.createElement('video');
        document.querySelector('#movie_player video').replaceWith(video);
        document.querySelector('#movie_player').classList.remove('ad-showing');
      });
      await f.page.waitForFunction(() =>
        !document.querySelector('.subtitle-container')?.hidden &&
      document.querySelector('.original-subtitle')?.textContent
        .startsWith('Hallo Welt'));
      await healthy(f);
    });

  test('an English-caption 429 leaves original captions usable without retries',
    {timeout: 15000}, async t => {
      const f = await fixture(productionBrowser, t,
        {translatable: true, englishStatus: 429});
      await f.open();
      await f.mounted();
      await f.translationFailed;
      assert.equal(await f.page.$eval('.translated-subtitle', node =>
        node.textContent), '');
      assert.equal(
        f.requests.filter(request => request.tlang === 'en').length, 1,
      );
      await healthy(f);
    });

  for (const initialOn of [false, true]) {
    test('trusted CC choice survives acquisition cleanup ' +
      `(initial ${initialOn})`,
    async t => {
      const f = await fixture(productionBrowser, t,
        {initialOn, delayed: true});
      await f.open();
      await f.page.waitForFunction(() => window.starts > 0);
      // Startup has turned CC on. Choose the opposite of its original setting
      // to check that cleanup keeps the user's choice instead of resetting.
      if (initialOn) {
        await f.page.focus('.ytp-subtitles-button');
        await f.page.keyboard.press('c');
      } else {
        await f.page.click('.ytp-subtitles-button');
        await f.page.click('.ytp-subtitles-button');
      }
      const chosen = String(!initialOn);
      assert.equal(await f.page.$eval('.ytp-subtitles-button', button =>
        button.getAttribute('aria-pressed')), chosen);
      f.release();
      await f.mounted();
      assert.equal(await f.page.$eval('.ytp-subtitles-button', button =>
        button.getAttribute('aria-pressed')), chosen);
      assert(await f.page.evaluate(() =>
        window.trustedClicks.length + window.trustedKeys.length > 0));
      await healthy(f);
    });
  }
}
