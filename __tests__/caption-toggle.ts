import {mountCaptionToggle} from '../content/lib/captionToggle.js';

describe('player caption toggle', () => {
  let controller: AbortController;
  beforeEach(() => { controller = new AbortController(); });
  afterEach(() => {
    controller.abort();
    document.body.replaceChildren();
  });

  it('appears after autoplay, exposes its state and leaves native CC alone',
    () => {
      document.body.innerHTML = '<div id="movie_player">' +
        '<div class="ytp-right-controls"><button class="ytp-button">' +
        '<span class="ytp-autonav-toggle-button"></span></button>' +
        '<button class="ytp-subtitles-button" aria-pressed="true">CC</button>' +
        '</div></div>';
      const change = jest.fn();
      mountCaptionToggle(true, change, controller.signal);
      const toggle = document.querySelector<HTMLButtonElement>(
        '.caption-toggle',
      )!;
      expect(toggle.previousElementSibling?.querySelector(
        '.ytp-autonav-toggle-button')).not.toBeNull();
      expect(toggle.getAttribute('aria-pressed')).toBe('true');
      toggle.click();
      expect(change).toHaveBeenLastCalledWith(false);
      expect(toggle.getAttribute('aria-pressed')).toBe('false');
      expect(document.querySelector('.ytp-subtitles-button')
        ?.getAttribute('aria-pressed')).toBe('true');
      toggle.click();
      expect(change).toHaveBeenLastCalledWith(true);
    });

  it('handles late/replaced controls and removes itself on navigation',
    async () => {
      mountCaptionToggle(false, jest.fn(), controller.signal);
      document.body.innerHTML = '<div id="movie_player">' +
        '<button class="ytp-settings-button">Settings</button></div>';
      await Promise.resolve();
      const toggle = document.querySelector('.caption-toggle');
      expect(toggle?.nextElementSibling?.className).toBe('ytp-settings-button');
      document.querySelector('#movie_player')!.innerHTML =
        '<button class="ytp-subtitles-button">CC</button>';
      await Promise.resolve();
      expect(document.querySelector('.caption-toggle')).toBe(toggle);
      expect(toggle?.getAttribute('aria-pressed')).toBe('false');
      controller.abort();
      await Promise.resolve();
      expect(document.querySelector('.caption-toggle')).toBeNull();
    });
});
