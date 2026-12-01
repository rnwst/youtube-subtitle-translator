import {
  learningLanguageCodes, learningLanguages, learningLanguagesKey,
  readLearningLanguages, writeLearningLanguages,
} from '../settings.js';
import {YTLanguageCode} from '../types.js';

const list = document.querySelector<HTMLOListElement>('#languages')!;
const select = document.querySelector<HTMLSelectElement>('#language')!;
const fieldset = document.querySelector<HTMLFieldSetElement>('#settings')!;
const status = document.querySelector<HTMLElement>('#status')!;
const names = new Intl.DisplayNames(['en'], {type: 'language'});
const name = (code: string) => names.of(code) ?? code;
let languages: YTLanguageCode[] = [];
let settingsChanged = false;

function render() {
  list.replaceChildren();
  languages.forEach((code, index) => {
    const item = document.createElement('li');
    const label = document.createElement('span');
    label.textContent = name(code);
    item.append(label);
    for (const [text, offset] of [['Move up', -1], ['Move down', 1],
      ['Remove', 0]] as const) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = text;
      button.setAttribute('aria-label', `${text}: ${name(code)}`);
      button.disabled = offset !== 0 &&
        (index + offset < 0 || index + offset >= languages.length);
      button.addEventListener('click', () => {
        const next = [...languages];
        next.splice(index, 1);
        if (offset) next.splice(index + offset, 0, code);
        void save(next, offset ? {code, text} : undefined);
      });
      item.append(button);
    }
    list.append(item);
  });
  const selected = select.value;
  select.replaceChildren(...learningLanguageCodes
    .filter((code) => !languages.includes(code))
    .sort((a, b) => name(a).localeCompare(name(b), 'en'))
    .map((code) => new Option(name(code), code)));
  if ([...select.options].some((option) => option.value === selected)) {
    select.value = selected;
  }
  select.disabled = !select.options.length;
  document.querySelector<HTMLButtonElement>('#add')!.disabled = select.disabled;
  document.querySelector<HTMLElement>('#empty')!.hidden = languages.length > 0;
}

async function save(
  next: YTLanguageCode[], focus?: {code: string; text: string},
) {
  fieldset.disabled = true;
  try {
    await writeLearningLanguages(next);
    languages = next;
    render();
    status.textContent = 'Settings saved.';
  } catch {
    status.textContent = 'Could not save settings. Please try again.';
  } finally {
    fieldset.disabled = false;
  }
  const button = focus && [...list.querySelectorAll('button')].find(
    (value) => value.getAttribute('aria-label') ===
      `${focus.text}: ${name(focus.code)}` && !value.disabled,
  );
  (button || select).focus();
}

document.querySelector('#add-language')!.addEventListener('submit', (evt) => {
  evt.preventDefault();
  const next = learningLanguages([...languages, select.value]);
  if (next.length !== languages.length) void save(next);
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes[learningLanguagesKey]) return;
  settingsChanged = true;
  const next = learningLanguages(changes[learningLanguagesKey].newValue);
  // Our own save also emits this event. Avoid replacing focused controls twice.
  if (JSON.stringify(next) === JSON.stringify(languages)) return;
  languages = next;
  render();
});

void readLearningLanguages().then((stored) => {
  if (!settingsChanged) languages = stored;
  render();
  fieldset.disabled = false;
  status.textContent = '';
}).catch(() => {
  status.textContent = 'Could not load settings. Please reload this page.';
});
