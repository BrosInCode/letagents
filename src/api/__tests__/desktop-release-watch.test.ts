import assert from 'node:assert/strict';
import test from 'node:test';

import { parseDesktopReleaseAnnouncement } from '../../../shared/desktop-release-announcement.mjs';
import { createDesktopReleaseWatch } from '../releases/desktop-release-watch.js';

test('the watch announces the first release it reads, then only newer ones', async () => {
  const versions = ['0.1.144', '0.1.144', '0.1.143', '0.1.145', '0.2.0'];
  const watch = createDesktopReleaseWatch({ loadVersion: async () => versions.shift()! });
  const heard: string[] = [];
  const stop = watch.announcer.subscribe((version) => heard.push(version));
  assert.equal(watch.announcer.latest(), null);
  for (let read = 0; read < 5; read += 1) await watch.pollOnce();
  assert.deepEqual(heard, ['0.1.144', '0.1.145', '0.2.0'], 'a repeat and an older manifest are not announced');
  assert.equal(watch.announcer.latest(), '0.2.0');
  stop();
});

test('a failed read keeps the last release and is logged once until a read succeeds', async () => {
  const answers: Array<string | Error> = ['0.1.144', new Error('HTTP 503'), new Error('HTTP 503'), '0.1.145', new Error('timeout')];
  const warnings: string[] = [];
  const watch = createDesktopReleaseWatch({
    loadVersion: async () => {
      const answer = answers.shift()!;
      if (answer instanceof Error) throw answer;
      return answer;
    },
    warn: (message) => warnings.push(message),
  });
  const heard: string[] = [];
  watch.announcer.subscribe((version) => heard.push(version));
  assert.equal(await watch.pollOnce(), '0.1.144');
  assert.equal(await watch.pollOnce(), '0.1.144');
  assert.equal(await watch.pollOnce(), '0.1.144');
  assert.equal(await watch.pollOnce(), '0.1.145');
  assert.equal(await watch.pollOnce(), '0.1.145');
  assert.deepEqual(heard, ['0.1.144', '0.1.145']);
  assert.equal(warnings.length, 2, 'one warning for each failure streak');
  assert.match(warnings[0]!, /HTTP 503/);
});

test('an unsubscribed listener hears nothing more', async () => {
  let version = '0.1.144';
  const watch = createDesktopReleaseWatch({ loadVersion: async () => version });
  const heard: string[] = [];
  const stop = watch.announcer.subscribe((next) => heard.push(next));
  await watch.pollOnce();
  stop();
  version = '0.1.145';
  await watch.pollOnce();
  assert.deepEqual(heard, ['0.1.144']);
});

test('the announcement payload accepts only a numeric x.y.z version', () => {
  assert.deepEqual(parseDesktopReleaseAnnouncement({ version: '0.1.145' }), { version: '0.1.145' });
  assert.deepEqual(parseDesktopReleaseAnnouncement({ version: ' 1.2.3 ' }), { version: '1.2.3' });
  for (const value of [null, [], 'v0.1.145', {}, { version: 145 }, { version: '0.1' }, { version: '0.1.145-beta' }, { version: '1.2.3\n4.5.6' }]) {
    assert.equal(parseDesktopReleaseAnnouncement(value), null, JSON.stringify(value));
  }
});
