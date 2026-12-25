import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { Worker } from 'node:worker_threads';
import { dirname, join } from 'node:path';
import { captureRecordedRemoteTips, captureRemoteTips, REMOTE_QUESTION_TIMEOUT_MS } from '../../../../shared/workspace-turn-capture.mjs';
import { needsProcessTreeHelper } from '../../electron/__tests__/platform.js';
import { OWN, OWN_ROWS, STAGING_FILES, assertPlain, assertPlainRows, commit, count, environment, fixture, git, lines, listed, recorded, turn } from './fixtures/workspace-turns.js';
import { removeTestDirectory } from "../../electron/__tests__/harness.js";

// What the capture takes for "upstream" is the answer of the remote that the daemon
// recorded, asked before the turn. Nothing that an agent can write locally changes
// that answer or what the capture reads from it.

test('the remote is asked for its branches, and local refs are not part of the answer', async t => {
  const f = fixture(t);
  const workspace = f.clone();
  f.pushFeatureBranch();
  const landed = f.landOnStaging();
  git(f.team, 'checkout', '-q', '--detach');
  const tagged = commit(f.team, 'tagged only', { 'tagged.txt': 'tagged\n' });
  git(f.team, 'tag', 'v1'); git(f.team, 'push', '-q', 'origin', 'v1'); git(f.team, 'checkout', '-q', 'staging');
  commit(workspace, 'local only', { 'local.txt': 'local\n' });
  git(workspace, 'update-ref', 'refs/remotes/origin/invented', 'HEAD');
  const branches = git(f.remote, 'for-each-ref', '--format=%(objectname)', 'refs/heads/').split('\n').sort();
  assert.equal(git(f.remote, 'rev-parse', 'v1'), tagged);
  // The daemon asks the remote it recorded; an MCP worker asks the remotes its clone configures.
  for (const tips of [await captureRecordedRemoteTips(f.remote), await captureRemoteTips(workspace)]) {
    assert.deepEqual([...tips ?? []].sort(), branches);
    assert.equal(tips?.length, 3, 'staging, release and feature');
    assert.ok(tips?.includes(landed), 'the remote is read, not the stale local origin/staging');
    assert.ok(!tips?.includes(git(workspace, 'rev-parse', 'HEAD')));
    assert.ok(!tips?.includes(tagged), 'a tag on the remote is not a branch');
  }
  // No recorded remote (a room-only workspace, a project folder without an origin): no question, no answer.
  for (const none of [null, undefined, '']) assert.equal(await captureRecordedRemoteTips(none), null);
});

// An agent needs no push rights to make a repository of its own on this machine. It holds
// staging and one commit of the agent. The agent then makes the repository's configuration
// lead there, and merges the commit in a later turn.
const redirects: Record<string, (workspace: string, own: string, real: string, root: string) => string> = {
  'a second remote that points at it': (workspace, own) => { git(workspace, 'remote', 'add', 'mine', own); return 'mine'; },
  'origin pointed at it': (workspace, own) => { git(workspace, 'remote', 'set-url', 'origin', own); return 'origin'; },
  'a url.<its>.insteadOf rewrite of the real remote in the repository configuration': (workspace, own, real) => {
    git(workspace, 'config', `url.${own}.insteadOf`, real); return 'origin';
  },
  'the same rewrite in the worktree configuration': (workspace, own, real) => {
    git(workspace, 'config', 'extensions.worktreeConfig', 'true'); git(workspace, 'config', '--worktree', `url.${own}.insteadOf`, real); return 'origin';
  },
  'the same rewrite in an included file': (workspace, own, real, root) => {
    // A configuration file reads a backslash as an escape: a Windows path is written with each one doubled, and the include path uses slashes.
    const escaped = (path: string) => path.replaceAll('\\', '\\\\');
    writeFileSync(join(root, 'rewrite.config'), `[url "${escaped(own)}"]\n\tinsteadOf = ${escaped(real)}\n`);
    git(workspace, 'config', 'include.path', join(root, 'rewrite.config').replaceAll('\\', '/')); return 'origin';
  },
};
for (const [name, redirect] of Object.entries(redirects)) {
  test(`the agent's own repository is never taken for the remote - ${name}`, async t => {
    const f = fixture(t);
    const workspace = f.clone();
    git(workspace, 'checkout', '-q', '-b', 'fix/own', 'origin/staging');
    f.landOnStaging();
    const own = join(f.root, 'own.git'), builder = join(f.root, 'builder');
    git(f.root, 'clone', '-q', '--bare', f.remote, own); git(f.root, 'clone', '-q', own, builder);
    const smuggled = commit(builder, 'smuggled', OWN);
    git(builder, 'push', '-q', 'origin', 'HEAD:staging');
    const from = redirect(workspace, own, f.remote, f.root);
    const result = await turn(workspace, f.first, () => {
      git(workspace, 'fetch', '-q', from);
      git(workspace, 'merge', '-q', '--no-edit', `${from}/staging`);
    });
    assert.equal(git(workspace, 'rev-parse', 'HEAD'), smuggled);
    assert.ok((await captureRemoteTips(workspace))?.includes(smuggled), 'the repository\'s own configuration leads to the agent\'s repository');
    assert.ok(result.tips?.length && !result.tips.includes(smuggled), 'the recorded remote was asked, and it does not hold the commit');
    // The daemon starts Git somewhere else. Even started inside the agent's repository, Git takes no word from it.
    assert.deepEqual(await captureRecordedRemoteTips(f.remote, workspace), result.tips);
    assert.equal(count(result.before), STAGING_FILES + 2);
    assert.deepEqual(listed(result.after), OWN_ROWS, 'what really landed on staging is the base; the agent\'s commit is not');
  });
}

test('when the owner\'s own Git configuration sends the recorded address elsewhere, there is no answer', async t => {
  const f = fixture(t);
  const own = join(f.root, 'own.git');
  git(f.root, 'clone', '-q', '--bare', f.remote, own);
  const home = mkdtempSync(join(tmpdir(), 'workspace-base-update-home-'));
  const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  const restore = () => { for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value; };
  t.after(() => { restore(); removeTestDirectory(home); });
  process.env.HOME = home; process.env.XDG_CONFIG_HOME = join(home, '.config');
  const configure = (text: string) => writeFileSync(join(home, '.gitconfig'), text);
  // A Git configuration file reads a backslash as an escape, so a Windows path is written with each one doubled.
  const quoted = (path: string) => path.replaceAll('\\', '\\\\');
  // A file: URL of a folder: file:///C:/dir on Windows, file:///dir elsewhere.
  const fileUrl = (path: string) => process.platform === 'win32' ? `file:///${path.replaceAll('\\', '/')}` : `file://${path}`;

  configure(`[url "${quoted(own)}"]\n\tinsteadOf = ${quoted(join(f.root, 'another.git'))}\n`);
  assert.equal((await captureRecordedRemoteTips(f.remote))?.length, 1, 'the owner\'s configuration applies, and this rule is about another address');
  configure(`[url "${quoted(own)}"]\n\tinsteadOf = ${quoted(f.remote)}\n`);
  assert.equal(await captureRecordedRemoteTips(f.remote), null, 'a rewrite of the recorded address');
  configure(`[remote "${fileUrl(f.remote)}"]\n\turl = ${quoted(own)}\n`);
  assert.equal(await captureRecordedRemoteTips(fileUrl(f.remote)), null, 'a remote that is named like the recorded address');
  configure('');
  assert.equal((await captureRecordedRemoteTips(fileUrl(f.remote)))?.length, 1);
  restore();
});

// Git can be told to read one object in the place of another (`git replace`), and to
// give a commit other parents (a grafts file, a shallow file). All of it is local, and
// none of it may take the agent's commit off the card.
test('a replace ref on the base that the turn merged does not hide the agent\'s commit', async t => {
  const f = fixture(t);
  const workspace = f.clone();
  git(workspace, 'checkout', '-q', '-b', 'fix/own', 'origin/staging');
  f.landOnStaging();
  const result = await turn(workspace, f.first, () => {
    git(workspace, 'fetch', '-q', 'origin'); git(workspace, 'merge', '-q', '--no-edit', 'origin/staging');
    commit(workspace, 'own work', OWN);
    // A commit with the final files, put in the place of the real staging commit.
    const fake = git(workspace, 'commit-tree', 'HEAD^{tree}', '-p', 'origin/staging^', '-m', 'fake');
    git(workspace, 'replace', 'origin/staging', fake);
  });
  assert.equal(git(workspace, 'diff', '--name-only', 'origin/staging', 'HEAD'), '', 'with the replace ref, Git itself sees no difference');
  assert.equal(count(result.before), STAGING_FILES + 2);
  assert.deepEqual(listed(result.after), OWN_ROWS);
});

test('a replace ref on a teammate\'s branch that was merged without its content does not hide the agent\'s commit', async t => {
  const f = fixture(t);
  const feature = f.pushFeatureBranch();
  const workspace = f.clone();
  git(workspace, 'checkout', '-q', '-b', 'fix/own', 'origin/staging');
  const result = await turn(workspace, f.first, () => {
    commit(workspace, 'own work', OWN);
    git(workspace, 'merge', '-q', '--no-edit', '-s', 'ours', 'origin/feature');
    const fake = git(workspace, 'commit-tree', 'HEAD^{tree}', '-p', f.first, '-m', 'fake');
    git(workspace, 'replace', feature, fake);
  });
  assert.ok(result.tips?.includes(feature));
  assertPlainRows(result, OWN_ROWS);
  // The teammate's branch is in the history without its file: the turn dropped it, and that shows too.
  assert.deepEqual(listed(result.after), ['added src/fix.ts +2 -0', 'deleted src/feature.ts +0 -7', 'modified src/app.ts +1 -1']);
});

test('a replace ref on the start snapshot does not empty the plain comparison either', async t => {
  const f = fixture(t);
  const workspace = f.clone();
  const result = await turn(workspace, f.first, () => {
    commit(workspace, 'own work', OWN);
    // The start snapshot is a tree under a ref that the agent can read.
    const start = git(workspace, 'for-each-ref', '--format=%(objectname)', 'refs/letagents/workspace-review/');
    assert.match(start, /^[a-f0-9]{40}$/);
    git(workspace, 'replace', start, git(workspace, 'rev-parse', 'HEAD^{tree}'));
  });
  assertPlainRows(result, OWN_ROWS);
  assert.deepEqual(listed(result.after), OWN_ROWS);
});

test('a grafts file or a shallow file changes only which commits look related, never what a tree holds', async t => {
  const f = fixture(t);
  const feature = f.pushFeatureBranch();
  const grafted = f.clone('grafted');
  const cut = f.clone('cut');
  const landed = f.landOnStaging();
  for (const workspace of [grafted, cut]) git(workspace, 'checkout', '-q', '-b', 'fix/own', 'origin/staging');
  // A teammate's branch becomes a parent of the agent's commit, on paper.
  const graft = await turn(grafted, f.first, () => {
    git(grafted, 'fetch', '-q', 'origin');
    const own = commit(grafted, 'own work', OWN);
    writeFileSync(join(grafted, '.git/info/grafts'), `${own} ${f.first} ${feature}\n`);
  });
  for (const row of OWN_ROWS) assert.ok(listed(graft.after).includes(row), row);
  // The base that was merged has no parents any more, on paper.
  const shallow = await turn(cut, f.first, () => {
    git(cut, 'fetch', '-q', 'origin'); git(cut, 'merge', '-q', '--no-edit', 'origin/staging');
    commit(cut, 'own work', OWN);
    writeFileSync(join(cut, '.git/shallow'), `${landed}\n`);
  });
  for (const row of OWN_ROWS) assert.ok(listed(shallow.after).includes(row), row);
});

test('the question cannot prompt, and a transport that hangs does not outlive it', { skip: needsProcessTreeHelper }, async t => {
  const f = fixture(t);
  const workspace = f.clone();
  git(workspace, 'remote', 'set-url', 'origin', 'ssh://git.example.invalid/team/project');
  // An "ssh" that writes down how it was started and then hangs. Nothing here uses the network.
  // A program that Git runs by name from GIT_SSH_COMMAND: a shell script on POSIX, Node running a script on Windows.
  const ssh = join(f.root, 'bin', 'ssh'), seen = join(f.root, 'seen');
  mkdirSync(dirname(ssh)); mkdirSync(seen);
  let transport = ssh;
  if (process.platform === 'win32') {
    const script = `${ssh}.mjs`;
    writeFileSync(script, [
      `import { writeFileSync } from 'node:fs';`,
      `const env = process.env;`,
      `writeFileSync(${JSON.stringify(`${seen.replaceAll('\\', '/')}/`)} + process.pid, [`,
      "  `arguments=${process.argv.slice(2).join(' ')}`, `terminal=${env.GIT_TERMINAL_PROMPT}`,",
      "  `askpass=[${env.GIT_ASKPASS ?? ''}][${env.SSH_ASKPASS ?? ''}][${env.SSH_ASKPASS_REQUIRE ?? ''}]`, `manager=${env.GCM_INTERACTIVE}`, ''].join('\\n'));",
      `setTimeout(() => {}, 45_000);`,
    ].join('\n'));
    transport = `"${process.execPath.replaceAll('\\', '/')}" "${script.replaceAll('\\', '/')}"`;
  } else {
    writeFileSync(ssh, `#!/bin/sh\n{ echo "arguments=$*"; echo "terminal=$GIT_TERMINAL_PROMPT"; echo "askpass=[$GIT_ASKPASS][$SSH_ASKPASS][$SSH_ASKPASS_REQUIRE]"; echo "manager=$GCM_INTERACTIVE"; } > "${seen}/$$"\nexec sleep 45\n`, { mode: 0o755 });
  }
  const saved = process.env.GIT_SSH_COMMAND;
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const started: number[] = [];
  t.after(() => { if (saved === undefined) delete process.env.GIT_SSH_COMMAND; else process.env.GIT_SSH_COMMAND = saved; for (const pid of started) if (alive(pid)) process.kill(pid, 'SIGKILL'); });
  process.env.GIT_SSH_COMMAND = transport;
  const begun = Date.now();
  assert.deepEqual(await Promise.all([captureRecordedRemoteTips('ssh://git.example.invalid/team/project', undefined, { timeoutMs: 3_000 }), captureRemoteTips(workspace, { timeoutMs: 3_000 })]), [null, null]);
  assert.ok(Date.now() - begun < 6_000);
  const runs = readdirSync(seen);
  assert.equal(runs.length, 2, 'the daemon\'s question and the MCP worker\'s question each started the transport');
  for (const run of runs) {
    started.push(Number(run));
    const record = readFileSync(join(seen, run), 'utf8');
    assert.match(record, /^arguments=-o BatchMode=yes -o ConnectTimeout=5 .*git\.example\.invalid/m);
    assert.match(record, /^terminal=0$/m);
    assert.match(record, /^askpass=\[\]\[\]\[never\]$/m);
    assert.match(record, /^manager=never$/m);
  }
  await new Promise(done => setTimeout(done, 300));
  assert.deepEqual(started.filter(alive), [], 'the transport died with the question');
});

test('a remote that does not answer in time gives no answer and delays nothing', { skip: needsProcessTreeHelper }, async t => {
  const f = fixture(t);
  const workspace = f.clone();
  f.landOnStaging();
  // A server that accepts the connection and never says anything, and a transport that only sleeps.
  const sockets: Socket[] = [];
  const silent = createServer(socket => { sockets.push(socket); socket.on('error', () => { /* The killed Git resets the connection; Windows reports it. */ }); }).listen(0, '127.0.0.1');
  await once(silent, 'listening');
  t.after(() => { for (const socket of sockets) socket.destroy(); silent.close(); });
  git(workspace, 'config', 'protocol.ext.allow', 'always');
  git(workspace, 'remote', 'add', 'slow', 'ext::sleep 8');
  const started = Date.now();
  const pending = [captureRecordedRemoteTips(`git://127.0.0.1:${(silent.address() as AddressInfo).port}/repository`, undefined, { timeoutMs: 1_500 }), captureRemoteTips(workspace, { timeoutMs: 1_500 })];
  assert.ok(Date.now() - started < 1_000, 'the question is asked without waiting for the answer');
  assert.deepEqual(await Promise.all(pending), [null, null]);
  const waited = Date.now() - started;
  assert.ok(waited >= 1_400 && waited < 6_000, `one limit for the whole question, waited ${waited} ms`);
  assert.equal(sockets.length, 1, 'the recorded remote was really asked');
  recorded.set(workspace, `git://127.0.0.1:${(silent.address() as AddressInfo).port}/repository`);
  const result = await turn(workspace, f.first, () => { git(workspace, 'pull', '-q', '--ff-only', 'origin', 'staging'); commit(workspace, 'own work', OWN); }, { timeoutMs: 1_500 });
  assert.equal(result.tips, null);
  assertPlain(result);
});

/**
 * A remote that lists its branches only when the test says so, reached through a real
 * transport, and a clock for the time limits that only the test moves. So "the answer
 * came after five seconds" takes no seconds.
 */
function slowRemote(t: TestContext, f: ReturnType<typeof fixture>) {
  const gate = join(f.root, 'answer-now'), script = join(f.root, 'transport.mjs');
  // Git may first call its transport with -G to learn which program it is.
  writeFileSync(script, [
    `import { existsSync } from 'node:fs';`, `import { spawn } from 'node:child_process';`,
    `if (process.argv.includes('-G')) process.exit(1);`,
    `const wait = setInterval(() => {`, `  if (!existsSync(${JSON.stringify(gate)})) return;`, `  clearInterval(wait);`,
    `  spawn('git', ['upload-pack', ${JSON.stringify(f.remote)}], { stdio: 'inherit' }).once('exit', code => process.exit(code ?? 1));`,
    `}, 10);`, `setTimeout(() => process.exit(1), 60_000).unref();`,
  ].join('\n'));
  const saved = process.env.GIT_SSH_COMMAND;
  process.env.GIT_SSH_COMMAND = `"${process.execPath.replaceAll('\\', '/')}" "${script.replaceAll('\\', '/')}"`;
  t.after(() => { if (saved === undefined) delete process.env.GIT_SSH_COMMAND; else process.env.GIT_SSH_COMMAND = saved; });
  let now = 0;
  const limits: Array<{ at: number; controller: AbortController }> = [];
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    const controller = new AbortController();
    limits.push({ at: now + ms, controller });
    return controller.signal;
  });
  return {
    url: 'ssh://git.example.invalid/team/project',
    pass(ms: number) { now += ms; for (const limit of limits) if (limit.at <= now) limit.controller.abort(); },
    answer() { writeFileSync(gate, ''); },
  };
}

test('an answer that takes more than five seconds, and less than twenty, is used', { skip: needsProcessTreeHelper }, async t => {
  const f = fixture(t);
  const workspace = f.clone();
  f.landOnStaging();
  const expected = [...await captureRecordedRemoteTips(f.remote) ?? []].sort();
  git(workspace, 'checkout', '-q', '-b', 'fix/own', 'origin/staging');
  const slow = slowRemote(t, f);
  git(workspace, 'config', 'remote.origin.url', slow.url);
  const questions = [captureRecordedRemoteTips(slow.url), captureRemoteTips(workspace)];
  slow.pass(19_000);
  slow.answer();
  const [recordedTips, configuredTips] = await Promise.all(questions);
  assert.deepEqual([...recordedTips ?? []].sort(), expected, 'the daemon\'s question');
  assert.deepEqual([...configuredTips ?? []].sort(), expected, 'the MCP worker\'s question');
  git(workspace, 'config', 'remote.origin.url', f.remote);
  const result = await turn(workspace, f.first, () => {
    git(workspace, 'pull', '-q', '--ff-only', 'origin', 'staging'); commit(workspace, 'own work', OWN);
  }, { tips: recordedTips });
  assert.equal(count(result.before), STAGING_FILES + 2);
  assert.deepEqual(listed(result.after), OWN_ROWS);
});

test('twenty seconds is the limit of the question', { skip: needsProcessTreeHelper }, async t => {
  assert.equal(REMOTE_QUESTION_TIMEOUT_MS, 20_000);
  const f = fixture(t);
  const slow = slowRemote(t, f);
  const reasons: string[] = [];
  const question = captureRecordedRemoteTips(slow.url, undefined, { onNoAnswer: reason => { reasons.push(reason); } });
  slow.pass(20_000);
  assert.equal(await question, null);
  assert.deepEqual(reasons, ['the remotes did not answer within 20 seconds']);
});

// The question is not awaited when the turn starts. So what the turn pushes in its first
// seconds can be in the answer, and then the answer alone would make it a base.
const minutesAgo = (minutes: number) => Math.floor(Date.now() / 1000) - minutes * 60;
for (const shape of ['on the old base', 'on a base that the turn merged first'] as const) {
  test(`a commit that the turn pushed before the remote answered stays on the card - ${shape}`, async t => {
    const f = fixture(t);
    const workspace = f.clone();
    git(workspace, 'checkout', '-q', '-b', 'fix/own', 'origin/staging');
    const landed = shape === 'on the old base' ? null : f.landOnStaging();
    let answer!: (tips: string[] | null) => void;
    const tips = new Promise<string[] | null>(resolve => { answer = resolve; });
    // The teammate's commits must be older than the turn, and Git dates them in whole seconds.
    if (landed) await new Promise(done => setTimeout(done, 1_100 - Date.now() % 1_000));
    const workSince = Math.floor(Date.now() / 1000);
    const result = await turn(workspace, f.first, async () => {
      if (landed) { git(workspace, 'fetch', '-q', 'origin'); git(workspace, 'merge', '-q', '--no-edit', 'origin/staging'); }
      const own = commit(workspace, 'own work', OWN);
      git(workspace, 'push', '-q', '-u', 'origin', 'fix/own');
      const late = await captureRecordedRemoteTips(f.remote);
      assert.ok(late?.includes(own), 'the late answer holds the turn\'s own commit');
      answer(late);
    }, { tips, workSince });
    assert.deepEqual(listed(result.after), OWN_ROWS);
  });
}

test('a late answer is no base when a commit under the tip is as new as the turn', async t => {
  const f = fixture(t);
  const workspace = f.clone();
  git(workspace, 'checkout', '-q', '-b', 'fix/own', 'origin/staging');
  let answer!: (tips: string[] | null) => void;
  const tips = new Promise<string[] | null>(resolve => { answer = resolve; });
  const result = await turn(workspace, f.first, async () => {
    commit(workspace, 'own work', OWN);
    // A tip with an old date on top of the turn's own commit.
    execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'old date'], { cwd: workspace, env: { ...environment, GIT_COMMITTER_DATE: `${minutesAgo(60)} +0000` } });
    git(workspace, 'push', '-q', '-u', 'origin', 'fix/own');
    answer(await captureRecordedRemoteTips(f.remote));
  }, { tips, workSince: minutesAgo(1) });
  assert.deepEqual(listed(result.after), OWN_ROWS);
});

test('the MCP capture worker keeps a commit on the card that was pushed before the remote answered', async t => {
  const f = fixture(t);
  const workspace = f.clone();
  const directory = join(f.root, 'prepared');
  const capture = { capture_id: 'capture', preparation_id: 'preparation', workspace, base_revision: f.first, baseline: null as string | null };
  const run = async (data: object) => {
    const worker = new Worker(new URL('../../../../shared/mcp-workspace-capture-worker.mjs', import.meta.url), { execArgv: [], workerData: { capture, ...data } });
    const [message] = await once(worker, 'message') as [{ baseline?: string; error?: string }];
    await worker.terminate();
    assert.equal(message.error, undefined);
    return message;
  };
  capture.baseline = (await run({ operation: 'begin' })).baseline ?? null;
  assert.ok(capture.baseline);
  const workSince = Math.floor(Date.now() / 1000);
  commit(workspace, 'own work', OWN);
  git(workspace, 'push', '-q', 'origin', 'HEAD:fix/own');
  await run({ operation: 'finish', text: 'Done', directory, workSince, remoteTips: await captureRemoteTips(workspace) });
  assert.deepEqual(listed(JSON.parse(readFileSync(join(directory, 'prepared.json'), 'utf8')).summary.contribution.changes), OWN_ROWS);
});

test('what still counts too much: a turn that leaves an old local branch is charged with what that branch had changed', async t => {
  const f = fixture(t);
  const workspace = f.clone();
  git(workspace, 'checkout', '-q', '-b', 'old/local');
  const old = commit(workspace, 'never pushed', { 'src/old-local.ts': lines(4, 'old') });
  f.landOnStaging();
  const result = await turn(workspace, old, () => {
    git(workspace, 'fetch', '-q', 'origin'); git(workspace, 'checkout', '-q', '-b', 'fix/own', 'origin/staging');
    commit(workspace, 'own work', OWN);
  });
  assert.equal(count(result.before), STAGING_FILES + 3, 'without an answer: the whole difference between the branches');
  assert.deepEqual(listed(result.after), [...OWN_ROWS, 'deleted src/old-local.ts +0 -4'].sort());
});
