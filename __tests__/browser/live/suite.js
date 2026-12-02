import {after, before, describe, test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {buildFixtures, launch, install, browserLabel} from '../harness.js';
import {signInYouTube, transferYouTubeSession} from './sign-in.js';
import {translatorSuite} from './translators.js';
import {productionParsers, validateMetadata, validateNativeCaptions,
  validateTranscript, readPlayerState, validatePlayer, nativeSourceSamples,
  readSubtitleRendering} from '../contracts.js';
import {Unverified, KnownLimitation, liveVideos, until, untilContent,
  responseJSON,
  observePage, pageMetadata, availability, failure, navigationFailure,
  nativeCaptionResponses, overallOutcome, clickNativeCC, clickControl}
  from './support.js';

export function liveSuite(browserName) {
  describe(`${browserLabel(browserName)} live checks`, () => {
    let build;
    let versionShown = false;
    const environment = {
      // Share only the immutable build. Each suite still launches its own
      // browser/profile, so sign-in or provider failures remain independent.
      build: () => build ??=
        buildFixtures(browserName, undefined, {live: true}),
      showVersion(version) {
        if (versionShown) return;
        console.log(`${browserLabel(browserName)} live checks — ${version}`);
        versionShown = true;
      },
    };
    after(async () => {
      // A rejected build has already cleaned up its temporary directory.
      const artifacts = await build?.catch(() => undefined);
      if (artifacts) {
        await fs.rm(artifacts.directory, {recursive: true, force: true});
      }
    });
    translatorSuite(browserName, environment);
    describe('YouTube', () => youTubeSuite(browserName, environment));
  });
}

function youTubeSuite(browserName, environment) {
  const authenticate = process.env.YT_LIVE_AUTH === '1';
  const credentials = authenticate ? {email: process.env.YT_ACCOUNT_EMAIL,
    password: process.env.YT_ACCOUNT_PWD} : undefined;
  // The extension build and browser subprocesses do not need credentials.
  delete process.env.YT_ACCOUNT_EMAIL;
  delete process.env.YT_ACCOUNT_PWD;
  const videos = liveVideos();
  const report = {mode: 'live', browser: browserName,
    started: new Date().toISOString(),
    version: null, setup: 'unverified', videos: []};
  let artifacts;
  let browser;
  let parsers;

  before(async () => {
    if (authenticate) report.authentication = {outcome: 'unverified'};
    if (authenticate && (!credentials.email || !credentials.password)) {
      const reason = 'sign-in-credentials-missing';
      report.authentication.reason = reason;
      throw new Unverified(`${reason}: set YT_ACCOUNT_EMAIL and ` +
        'YT_ACCOUNT_PWD');
    }
    artifacts = await environment.build();
    browser = await launch(artifacts.directory, browserName, {authenticate});
    report.version = await browser.version();
    environment.showVersion(report.version);
    if (authenticate) {
      let loginBrowser;
      try {
        // Google rejects automated Firefox sign-in. Authenticate in Chromium,
        // then verify the transferred YouTube session in the test browser.
        loginBrowser = browserName === 'firefox' ?
          await launch(artifacts.directory, 'chromium', {authenticate}) :
          browser;
        await signInYouTube(loginBrowser, credentials);
        if (loginBrowser !== browser) {
          await transferYouTubeSession(loginBrowser, browser);
        }
        report.authentication = {outcome: 'pass'};
      } catch (error) {
        report.authentication = failure(error);
        // Omit raw authenticated-page data from launch/transfer errors.
        throw new Unverified(report.authentication.reason);
      } finally {
        credentials.email = credentials.password = undefined;
        if (loginBrowser && loginBrowser !== browser) {
          await loginBrowser.close();
        }
      }
    }
    await install(browser, artifacts.production,
      [...new Set(videos.map(video => video.language))]);
    parsers = await productionParsers();
    report.setup = 'pass';
  }, {timeout: 120000});

  after(async () => {
    try {
      await browser?.close();
    } finally {
      const directory = process.env.YT_LIVE_REPORT_DIR ??
        path.join(os.tmpdir(), 'eld-live-reports');
      report.outcome = overallOutcome(report, videos.length * 8);
      await fs.mkdir(directory, {recursive: true});
      const file = path.join(directory, `${browserName}.json`);
      await fs.writeFile(file, JSON.stringify(report, null, 2) + '\n');
    }
  });

  const languages = new Intl.DisplayNames(['en'], {type: 'language'});
  for (const video of videos) {
    test(`Video ${video.videoId} (${languages.of(video.language)})`,
      {timeout: 300000}, async t => {
        const result = {...video, checks: [], responses: []};
        report.videos.push(result);
        const page = await browser.newPage();
        page.setDefaultTimeout(20000);
        t.after(async () => { if (!page.isClosed()) await page.close(); });
        await page.setViewport({width: 1280, height: 900});
        const capture = await observePage(page);
        t.after(async () => {
          result.responses = capture.summary();
          await capture.close();
        });
        const check = async (name, run, timeout = 90000) => {
          let passed = false;
          await t.test(name, {timeout}, async subtest => {
            try {
              const details = await run();
              result.checks.push({name, outcome: 'pass', ...details});
              passed = true;
            } catch (error) {
              if (error instanceof KnownLimitation) {
                result.checks.push({name, outcome: 'known-limitation',
                  reason: error.message});
                subtest.skip('YouTube returned empty captions; ' +
                  'transcript fallback is checked below');
                return;
              }
              const outcome = failure(error);
              result.checks.push({name, ...outcome});
              // Raw automation errors can contain signed URLs or session data.
              // eslint-disable-next-line preserve-caught-error
              throw new Error(`${outcome.outcome}: ${outcome.reason}`);
            }
          });
          return passed;
        };

        const opened = await check('Video page loads', async () => {
          let response;
          try {
            response = await page.goto(
              `https://www.youtube.com/watch?v=${video.videoId}&hl=en`,
              {waitUntil: 'domcontentloaded', timeout: 30000});
          } catch (error) {
            throw navigationFailure(error);
          }
          if (!response?.ok()) {
            throw new Unverified(`document-http-${response?.status() ?? 0}`);
          }
          await availability(page);
        });
        if (!opened) return;

        let tracks;
        await check('Video metadata reaches the extension', async () => {
          const metadata = await until(async () => {
            const value = await page.evaluate(pageMetadata, video.videoId);
            return value?.captions && value;
          }, 20000);
          await availability(page);
          tracks = validateMetadata(metadata, video.videoId, video.language);
          const bridged = await until(() => page.evaluate(id =>
            window.__eldLive.metadata.find(value =>
              value?.videoDetails?.videoId === id && value.captions),
          video.videoId), 10000);
          validateMetadata(bridged, video.videoId, video.language);
          assert.deepEqual(bridged.captions.playerCaptionsTracklistRenderer
            .captionTracks.map(track => track.languageCode).sort(),
          tracks.map(track => track.languageCode).sort(),
          'The extension must observe the native player caption languages');
          return {tracks: tracks.length};
        });

        const controls = await check('Caption control responds to user input',
          async () => {
            const state = await until(async () => {
              const state = await page.evaluate(readPlayerState);
              return state.video && state.cc && state;
            }, 15000);
            await availability(page);
            validatePlayer(state ?? {});
            await page.hover('#movie_player');
            await page.evaluate(() => {
              document.querySelector('#movie_player video').muted = true;
            });
            if (await page.$eval('#movie_player video', v => v.paused)) {
              await clickControl(page, '#movie_player .ytp-play-button');
            }
            const content = await untilContent(page, () => true);
            if (!content) throw new Unverified('ad-did-not-finish');
            await page.hover('#movie_player');
            // YouTube may turn CC back off after an empty download. Observe
            // the transition rather than requiring it to remain enabled.
            await clickNativeCC(page);
            if ((await page.evaluate(readPlayerState)).pressed === 'false') {
              await clickNativeCC(page);
            }
          });

        let sourceTrack;
        let transcriptCues;
        await check('Native captions contain usable data', async () => {
          if (!controls) throw new Unverified('player-prerequisite');
          const native = () => capture.responses.filter(entry =>
            entry.kind === 'native' && entry.videoId === video.videoId &&
            entry.complete);
          await until(() => native().length, 30000);
          const responses = native();
          if (responses.some(entry => entry.status === 200)) {
            assert(await until(() => page.evaluate(id =>
              window.__eldLive.native.some(value => value.videoId === id &&
                value.status === 200 && value.outcome === 'load'),
            video.videoId),
            5000), 'The extension must observe native caption responses');
          }
          const successful = nativeCaptionResponses(responses);
          for (const entry of successful) {
            validateNativeCaptions(responseJSON(entry), parsers.parseCaptions);
          }
          return {responses: successful.length};
        });

        for (const language of [video.language, 'en']) {
          const name = `${languages.of(language)} transcript is usable`;
          await check(name, async () => {
            if (!tracks) throw new Unverified('metadata-prerequisite');
            const track = tracks.filter(track =>
              track.languageCode.split('-')[0] === language.split('-')[0])
              .sort((a, b) => Number(a.kind === 'asr') -
                Number(b.kind === 'asr'))[0];
            if (!track) throw new Unverified('configured-track-unavailable');
            if (language === video.language) sourceTrack = track;
            assert(typeof track.vssId === 'string' && track.vssId,
              'Transcript selection requires the actual track vssId');
            const operationId = `live-${language}`;
            await page.evaluate(({videoId, track, operationId}) => {
              window.postMessage({origin: 'EASY_LANGUAGES_DICT_EXT',
                type: 'TRANSCRIPT_PANEL_REQUEST', content: {operationId,
                  videoId, vssId: track.vssId, languageCode: track.languageCode,
                  kind: track.kind ?? ''}}, location.origin);
            }, {videoId: video.videoId, track, operationId});
            const response = await until(() => page.evaluate(id =>
              window.__eldLive.panel.find(value => value.operationId === id),
            operationId), 15000);
            assert(response, 'The page bridge must answer transcript requests');
            if (response.outcome === 'rate-limited') {
              throw new Unverified('rate-limited');
            }
            const params = parsers.encodePanelParams(video.videoId,
              track.vssId);
            const matches = entry => {
              try {
                return entry.kind === 'panel' && entry.complete &&
                  Buffer.from(decodeURIComponent(entry.params), 'base64')
                    .equals(Buffer.from(params, 'base64'));
              } catch { return false; }
            };
            const entry = await until(() => capture.responses.find(matches),
              5000);
            const cues = validateTranscript(responseJSON(entry), video.videoId,
              parsers.parseTranscriptPanel);
            assert.equal(response.outcome, 'success',
              'The extension must parse the successful transcript response');
            if (language === video.language) transcriptCues = cues;
            return {cues: cues.length};
          });
        }

        const rendered = await check('Subtitles display at the right time',
          async () => {
            const media = await until(() => page.$eval('#movie_player video',
              video => video.readyState > 0), 10000);
            if (!media) throw new Unverified('media-unavailable');
            // Acquisition may still be waiting for its native-caption deadline.
            await page.waitForSelector('.subtitle-container', {timeout: 40000});
            // Use YouTube's own seek shortcut so its media buffering controller
            // follows the seek. Direct currentTime assignment can stall MSE.
            await page.focus('#movie_player');
            await page.keyboard.press('1');
            let state;
            const matched = await until(async () => {
              // Native source captions can finish during the transcript checks
              // or the seek. The overlay may use either transport; their cue
              // boundaries/text need not be identical. Require an exact match
              // to an observed response for the selected source track.
              const samples = nativeSourceSamples(capture.responses,
                video.videoId, sourceTrack, parsers.parseCaptions);
              if (transcriptCues) samples.push({source: 'transcript',
                cues: transcriptCues});
              state = await page.evaluate(readSubtitleRendering, samples);
              return state.matched && state.duration > 0 &&
                state.time >= state.duration * 0.09;
            }, 20000);
            if (!matched) {
              result.rendering = state;
              if (state.mediaError || state.readyState === 0) {
                throw new Unverified('media-unavailable');
              }
              if (!state.samples) {
                throw new Unverified('source-captions-prerequisite');
              }
              if (!(state.duration > 0 &&
                  state.time >= state.duration * 0.09)) {
                throw new Unverified('seek-not-observed');
              }
            }
            assert(matched,
              'Exactly one overlay must render text from the real response');
            return {source: state.matchedSource};
          });

        await check('Navigating away and back restores subtitles', async () => {
          if (!rendered) throw new Unverified('rendering-prerequisite');
          await page.$eval('.subtitle-container', node => {
            node.dataset.liveOldUi = '1';
          });
          const initial = await page.evaluate(() => ({
            timeOrigin: performance.timeOrigin, finish: window.__eldLive.finish,
          }));
          await clickControl(page, 'ytd-masthead a#logo');
          assert(await until(() => page.evaluate(() =>
            location.pathname === '/' &&
              !document.querySelector('.subtitle-container')), 20000),
          'YouTube home navigation must remove the overlay');
          await page.goBack({waitUntil: 'domcontentloaded', timeout: 20000});
          assert(await untilContent(page, () => page.evaluate(id =>
            new URL(location.href).searchParams.get('v') === id &&
              document.querySelectorAll('.subtitle-container').length === 1 &&
              !document.querySelector('[data-live-old-ui]'), video.videoId)),
          'Back navigation must remount exactly one fresh overlay');
          assert.equal(await page.evaluate(() => performance.timeOrigin),
            initial.timeOrigin,
            'The live check must exercise same-document navigation');
          // Cached metadata can remount the overlay before YouTube dispatches
          // its navigation-finish event. Observe it instead of racing it.
          assert(await until(() => page.evaluate(finish =>
            window.__eldLive.start > 0 && window.__eldLive.finish > finish,
          initial.finish), 10000),
          'YouTube must emit the navigation events modeled by the fixture');
        }, 150000);
      });
  }
}
