import {Readable} from 'node:stream';
import {spec} from 'node:test/reporters';

// Delegate formatting to Node's spec reporter, adding only section boundaries.
async function* separateSections(source) {
  for await (const event of source) {
    const {type, data} = event;
    const browser = type === 'test:stdout' &&
      /^(Chromium|Firefox): building /.test(data.message);
    const summary = type === 'test:diagnostic' && data.nesting === 0 &&
      /^tests \d+$/.test(data.message);
    if (browser || summary) {
      yield {type: 'test:stdout', data: {message: '\n'}};
    }
    yield event;
  }
}

export default async function* browserTestReporter(source) {
  yield* Readable.from(separateSections(source)).pipe(new spec());
}
