import {selectLearningCaption} from '../content/lib/captionSelection.js';
import {
  learningLanguages, readLearningLanguages, writeLearningLanguages,
} from '../settings.js';

function forestTrip(): YTVideoMetadataWithCaptions {
  // OoSdJ-LDAUo has ten manual caption languages and no audio language ID.
  return {
    captions: {playerCaptionsTracklistRenderer: {
      captionTracks: [
        'be', 'en', 'fr', 'de', 'it', 'pl', 'pt', 'ru', 'es', 'uk',
      ]
        .map((languageCode) => ({languageCode,
          baseUrl: `https://www.youtube.com/api/timedtext?lang=${languageCode}`,
          name: {simpleText: languageCode}, isTranslatable: true})),
      audioTracks: [{captionTrackIndices: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
        defaultCaptionTrackIndex: 1}],
    }},
    streamingData: {adaptiveFormats: []},
  } as unknown as YTVideoMetadataWithCaptions;
}

describe('learning language selection', () => {
  it('starts empty and validates stored languages in order', () => {
    expect(learningLanguages(undefined)).toEqual([]);
    expect(learningLanguages('pl')).toEqual([]);
    expect(learningLanguages(['pl', 'en', 'de', 'pl', null, 'invalid']))
      .toEqual(['pl', 'de']);
  });

  it('uses learning priority for the ambiguous forest-trip video', () => {
    const metadata = forestTrip();
    expect(selectLearningCaption(metadata, ['pl', 'de'])?.lang).toBe('pl');
    expect(selectLearningCaption(metadata, ['de', 'pl'])?.lang).toBe('de');
    expect(selectLearningCaption(metadata, ['ja', 'pl'])?.lang).toBe('pl');
    expect(selectLearningCaption(metadata, ['ja'])).toBeUndefined();
    expect(selectLearningCaption(metadata, [])).toBeUndefined();
  });

  it('never falls back to a translation when the source is known', () => {
    const metadata = forestTrip();
    metadata.captions.playerCaptionsTracklistRenderer.audioTracks[0]
      .audioTrackId = 'pl.0';
    expect(selectLearningCaption(metadata, ['de', 'pl'])?.lang).toBe('pl');
    expect(selectLearningCaption(metadata, ['de'])).toBeUndefined();
    metadata.captions.playerCaptionsTracklistRenderer.audioTracks[0]
      .audioTrackId = 'en.0';
    expect(selectLearningCaption(metadata, ['pl'])).toBeUndefined();
  });

  it('requires captions in the recognised source language', () => {
    const metadata = forestTrip();
    metadata.captions.playerCaptionsTracklistRenderer.audioTracks[0]
      .audioTrackId = 'ja.0';
    expect(selectLearningCaption(metadata, ['ja', 'pl'])).toBeUndefined();
  });

  it('still prefers manual source captions over automatic captions', () => {
    const metadata = forestTrip();
    const tracks =
      metadata.captions.playerCaptionsTracklistRenderer.captionTracks;
    const manual = tracks.find((track) => track.languageCode === 'pl')!;
    tracks.unshift({...manual, kind: 'asr'});
    expect(selectLearningCaption(metadata, ['de', 'pl'])?.track).toBe(manual);
  });
});

describe('cross-browser learning-language storage', () => {
  const originalChrome = global.chrome;
  let stored: unknown;
  beforeEach(() => {
    stored = undefined;
    // Like Firefox's chrome namespace, these methods return no Promise.
    global.chrome = {runtime: {}, storage: {local: {
      get: (_key: string, callback: (data: unknown) => void) => {
        callback({learningLanguages: stored});
      },
      set: (data: {learningLanguages: unknown}, callback: () => void) => {
        stored = data.learningLanguages;
        callback();
      },
    }}} as unknown as typeof chrome;
  });
  afterEach(() => { global.chrome = originalChrome; });

  it('loads empty defaults and persists the priority order using callbacks',
    async () => {
      await expect(readLearningLanguages()).resolves.toEqual([]);
      await writeLearningLanguages(['pl', 'de']);
      await expect(readLearningLanguages()).resolves.toEqual(['pl', 'de']);
    });

  it('reports storage failures instead of treating them as successful saves',
    async () => {
      Object.assign(chrome.runtime, {
        lastError: {message: 'Storage unavailable'},
      });
      await expect(readLearningLanguages())
        .rejects.toThrow('Storage unavailable');
      await expect(writeLearningLanguages(['pl']))
        .rejects.toThrow('Storage unavailable');
    });
});
