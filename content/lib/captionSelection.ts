import {YTLanguageCode} from '../../types.js';
import {getVideoLang} from './metadata.js';
import {getPreferredCaptionTrack} from './captions.js';

/** A known source language takes precedence over fallback priorities. */
export function selectLearningCaption(
  metadata: YTVideoMetadataWithCaptions, languages: YTLanguageCode[],
): {lang: YTLanguageCode; track: YTCaptionTrack} | undefined {
  const source = getVideoLang(metadata);
  const candidates = source ? languages.filter((lang) => lang === source) :
    languages;
  const tracks =
    metadata.captions.playerCaptionsTracklistRenderer.captionTracks;
  for (const lang of candidates) {
    if (lang === 'en') continue;
    const track = getPreferredCaptionTrack(tracks, lang);
    if (track) return {lang, track};
  }
}
