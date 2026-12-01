import {ytLanguageCodes} from './lang-codes.js';
import {YTLanguageCode} from './types.js';

export const learningLanguagesKey = 'learningLanguages';
export const learningLanguageCodes = ytLanguageCodes.filter(
  (code) => code !== 'en',
);

/** Validate stored preferences while preserving the user's priority order. */
export function learningLanguages(value: unknown): YTLanguageCode[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((code): code is YTLanguageCode =>
    learningLanguageCodes.includes(code)))];
}

export function readLearningLanguages(): Promise<YTLanguageCode[]> {
  // Firefox's chrome namespace requires callbacks for these storage methods.
  return new Promise((resolve, reject) => {
    chrome.storage.local.get(learningLanguagesKey, (stored) => {
      const error = chrome.runtime.lastError;
      if (error) reject(new Error(error.message));
      else resolve(learningLanguages(stored[learningLanguagesKey]));
    });
  });
}

export function writeLearningLanguages(languages: YTLanguageCode[]) {
  return new Promise<void>((resolve, reject) => {
    chrome.storage.local.set({[learningLanguagesKey]: languages}, () => {
      const error = chrome.runtime.lastError;
      if (error) reject(new Error(error.message));
      else resolve();
    });
  });
}
