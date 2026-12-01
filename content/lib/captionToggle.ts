/** Keep the toggle attached when YouTube creates or replaces its controls. */
export function mountCaptionToggle(
  enabled: boolean, onChange: (enabled: boolean) => void, signal: AbortSignal,
): void {
  signal.throwIfAborted();
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'ytp-button easy-languages-dict caption-toggle';
  // Use the same geometry for the symbol and its transparent, inverted state.
  // Fixed SVG coordinates keep both centred independently of installed fonts.
  const namespace = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(namespace, 'svg');
  svg.setAttribute('viewBox', '0 0 36 36');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const symbol = document.createElementNS(namespace, 'path');
  symbol.setAttribute('d', 'M8 15h11 M13.5 12v3 ' +
    'M10 15c1 4 4 7 8 9 M17 15c-1 4-4 7-8 9 ' +
    'M20 24l4-11 4 11 M21.5 20h5');
  symbol.setAttribute('fill', 'none');
  symbol.setAttribute('stroke', 'currentColor');
  symbol.setAttribute('stroke-width', '1.7');
  symbol.setAttribute('stroke-linecap', 'round');
  symbol.setAttribute('stroke-linejoin', 'round');
  const mask = document.createElementNS(namespace, 'mask');
  mask.id = `eld-caption-toggle-${crypto.randomUUID()}`;
  mask.setAttribute('maskUnits', 'userSpaceOnUse');
  mask.setAttribute('x', '0');
  mask.setAttribute('y', '0');
  mask.setAttribute('width', '36');
  mask.setAttribute('height', '36');
  const background = document.createElementNS(namespace, 'rect');
  background.setAttribute('width', '36');
  background.setAttribute('height', '36');
  background.setAttribute('fill', 'white');
  const cutout = symbol.cloneNode(true) as SVGPathElement;
  cutout.setAttribute('stroke', 'black');
  mask.append(background, cutout);
  const definitions = document.createElementNS(namespace, 'defs');
  definitions.append(mask);
  const oval = document.createElementNS(namespace, 'rect');
  oval.classList.add('caption-toggle-active');
  oval.setAttribute('x', '3');
  oval.setAttribute('y', '7');
  oval.setAttribute('width', '30');
  oval.setAttribute('height', '22');
  oval.setAttribute('rx', '11');
  oval.setAttribute('fill', 'currentColor');
  oval.setAttribute('mask', `url(#${mask.id})`);
  symbol.classList.add('caption-toggle-inactive');
  svg.append(definitions, oval, symbol);
  button.append(svg);
  button.setAttribute('aria-label', 'Subtitle translator captions');
  const update = () => {
    button.setAttribute('aria-pressed', String(enabled));
    button.title = `${enabled ? 'Hide' : 'Show'} subtitle translator captions`;
  };
  update();
  button.addEventListener('click', (evt) => {
    evt.stopPropagation();
    enabled = !enabled;
    update();
    onChange(enabled);
  }, {signal});
  const place = () => {
    const player = document.querySelector(
      '#movie_player, #player-container-id',
    );
    const autoplay = player?.querySelector('.ytp-autonav-toggle-button');
    // Desktop autoplay's clickable control wraps the inner toggle icon.
    const anchor = autoplay?.closest('button, .ytp-button') ?? autoplay;
    if (anchor?.parentElement) {
      if (anchor.nextElementSibling !== button) anchor.after(button);
      return;
    }
    const caption = player?.querySelector(
      '.ytp-subtitles-button, .ytp-settings-button, ' +
      '.ytm-closed-captioning-button, .ytmClosedCaptioningButtonButton, ' +
      '.ytm-settings-button',
    );
    if (caption?.parentElement) {
      if (caption.previousElementSibling !== button) caption.before(button);
    } else {
      const controls = player?.querySelector('.ytp-right-controls');
      if (controls && button.parentElement !== controls) {
        controls.prepend(button);
      }
    }
  };
  const observer = new MutationObserver(place);
  observer.observe(document.documentElement, {childList: true, subtree: true});
  signal.addEventListener('abort', () => {
    observer.disconnect();
    button.remove();
  }, {once: true});
  place();
}
