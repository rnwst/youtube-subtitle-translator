import {after, before, describe, test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {buildFixtures, launch, install} from '../harness.js';
import {translatorFailure} from './support.js';

export function translatorSuite(browserName) {
  describe(`${browserName}: live translators`, () => {
    const report = {mode: 'live', suite: 'translators', browser: browserName,
      started: new Date().toISOString(), version: null,
      setup: 'unverified', checks: []};
    let artifacts;
    let browser;
    let extension;

    before(async t => {
      artifacts = await buildFixtures(browserName, undefined, {live: true});
      browser = await launch(artifacts.directory, browserName);
      report.version = await browser.version();
      t.diagnostic(`LIVE translator checks: ${report.version}`);
      extension = await install(browser, artifacts.production, []);
      report.setup = 'pass';
    }, {timeout: 120000});

    after(async () => {
      try {
        await browser?.close();
      } finally {
        if (artifacts) {
          await fs.rm(artifacts.directory, {recursive: true, force: true});
        }
        report.outcome = report.setup === 'pass' &&
          report.checks.every(check => check.outcome === 'pass') ?
          'pass' : 'fail';
        const directory = process.env.YT_LIVE_REPORT_DIR ??
          path.join(os.tmpdir(), 'eld-live-reports');
        await fs.mkdir(directory, {recursive: true});
        const file = path.join(directory, `${browserName}-translators.json`);
        await fs.writeFile(file, JSON.stringify(report, null, 2) + '\n');
        console.log(`Sanitized live translator report: ${file}`);
      }
    });

    function check(name, run) {
      const result = {name, outcome: 'unverified', reason: 'not-run'};
      report.checks.push(result);
      test(name, {timeout: 30000}, async t => {
        result.reason = 'incomplete';
        try {
          await run();
          t.signal.throwIfAborted();
          result.outcome = 'pass';
          delete result.reason;
        } catch (error) {
          Object.assign(result, translatorFailure(error));
          throw error;
        }
      });
    }

    async function translate(translator, text, from, to) {
      // Sending from the options page reaches the real background listener in
      // both MV3 Chromium and MV2 Firefox. Fetch and headers stay native;
      // an explicit provider prevents UI fallback from hiding service failures.
      const response = await extension.optionsPage.evaluate(message =>
        new Promise((resolve, reject) => {
          chrome.runtime.sendMessage(message, response => {
            const error = chrome.runtime.lastError;
            if (error) reject(new Error(error.message));
            else resolve(response);
          });
        }), {translator, text, langCodes: {from, to}});
      assert.equal(response?.type, 'translation',
        `${translator}: ${response?.message ?? 'No translation response'}`);
      assert.equal(typeof response.translation, 'string');
      return response.translation;
    }

    for (const [provider, from] of [
      ['google', 'en-GB'], ['bing', 'en'], ['deepL', 'EN'],
    ]) {
      check(`${provider} translates`, async () => {
        assert.equal(await translate(provider, 'Hello', from,
          provider === 'deepL' ? 'DE' : 'de'), 'Hallo');
      });
    }

    check('deepL translates concurrent requests into different languages',
      async () => {
        const translations = await Promise.all([
          translate('deepL', 'iguanas ingest insects', 'EN', 'ZH'),
          translate('deepL', 'icy igloos invite imagination', 'EN', 'FR'),
          translate('deepL',
            'incredible iguanas illuminate intricate, imaginary islands',
            'EN', 'PL'),
        ]);
        assert.match(translations[0], /\p{Script=Han}/u);
        assert.match(translations[1], /iglous|igloos/i);
        assert.match(translations[2], /legwan|iguan/i);
      });

    check('deepL preserves the translated word’s context tags',
      async () => {
        const translation = await translate('deepL',
          'Ich sitze auf der <b>Bank</b> am Fluss.', 'DE', 'EN-GB');
        assert.match(translation, /<b>bench<\/b>/i);
      });
  });
}
