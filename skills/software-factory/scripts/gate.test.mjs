import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync,
  unlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { check, globToRegExp, parseContract } from './gate.mjs';

const GATE = fileURLToPath(new URL('./gate.mjs', import.meta.url));
const root = mkdtempSync(path.join(os.tmpdir(), 'gate-'));
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

// The tests must not depend on the git settings of the machine.
writeFileSync(path.join(root, 'gitconfig'), '');
process.env.GIT_CONFIG_GLOBAL = path.join(root, 'gitconfig');
process.env.GIT_CONFIG_NOSYSTEM = '1';

const NODE = `"${process.execPath}"`;
const PASSING = `${NODE} -e "process.exit(0)"`;

function ticketText(over = {}) {
  const fields = {
    Goal: 'the change works',
    Verification: `\`${PASSING}\``,
    Constraints: '`protected/**`, `*.sql`',
    Budget: '5 min, 10 lines',
    Fallback: 'delete the branch',
    ...over,
  };
  const lines = Object.entries(fields).filter(([, v]) => v !== null).map(([k, v]) => `${k}: ${v}`);
  return `# Ticket\n\n## Task Contract\n${lines.join('\n')}\n\n## Notes\nBudget: 1 min, 1 lines\n`;
}

// A checkout with a bare "origin", one base commit, and one pushed change on branch `work`.
function makeRepo() {
  const dir = mkdtempSync(path.join(root, 't-'));
  const origin = path.join(dir, 'origin.git');
  const work = path.join(dir, 'work');
  execFileSync('git', ['init', '--quiet', '--bare', origin]);
  execFileSync('git', ['init', '--quiet', '--initial-branch=main', work]);
  const git = (...args) => execFileSync('git', ['-C', work, ...args], { encoding: 'utf8' }).trim();
  const write = (name, content) => {
    mkdirSync(path.dirname(path.join(work, name)), { recursive: true });
    writeFileSync(path.join(work, name), content);
  };
  const commit = () => { git('add', '-A'); git('commit', '--quiet', '-m', 'c'); };
  git('config', 'user.name', 't');
  git('config', 'user.email', 't@example.com');
  git('config', 'core.autocrlf', 'false');
  git('remote', 'add', 'origin', origin);
  write('.gitignore', 'build/\n');
  write('app.txt', 'one\n');
  write('protected/keep.txt', 'a\nb\nc\nd\ne\n');
  commit();
  const base = git('rev-parse', 'HEAD');
  git('checkout', '--quiet', '-b', 'work');
  write('app.txt', 'two\n');
  commit();
  git('push', '--quiet', 'origin', 'work');
  const ticket = (over) => {
    const file = path.join(dir, 'ticket.md');
    writeFileSync(file, ticketText(over));
    return file;
  };
  return { dir, work, base, git, write, commit, ticket };
}

const run = (args, script = GATE, options = {}) => new Promise((resolve) => {
  execFile(process.execPath, [script, ...args], options, (error, stdout, stderr) => {
    resolve({ code: error ? error.code : 0, stdout, stderr, json: stdout ? JSON.parse(stdout) : null });
  });
});

const gateCheck = (repo, { over, extra = [] } = {}) =>
  run(['check', repo.ticket(over), '--worktree', repo.work, '--base', repo.base, ...extra]);

const last = (result) => result.json.gates.at(-1);

function assertRed(result, name, detail) {
  assert.equal(result.code, 1, result.stderr);
  assert.equal(result.json.ok, false);
  assert.deepEqual(last(result), { name, ok: false, detail });
}

function assertGreen(result, names = ['clean', 'files', 'diff', 'verify']) {
  assert.equal(result.code, 0, result.stderr || result.stdout);
  assert.deepEqual(result.json.gates.map((g) => [g.name, g.ok]), names.map((n) => [n, true]));
}

describe('contract', { concurrency: true }, () => {
  test('a full ticket is read', async () => {
    const file = path.join(root, 'good.md');
    writeFileSync(file, ticketText({ Verification: 'run `pnpm test` and see it pass' }).replace(/\n/g, '\r\n'));
    const result = await run(['contract', file]);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(result.json, {
      ok: true,
      missing: [],
      contract: {
        goal: 'the change works', verify: 'pnpm test', constraints: ['protected/**', '*.sql'],
        minutes: 5, lines: 10, fallback: 'delete the branch',
      },
    });
  });

  test('absent fields are named and the exit code is 1', async () => {
    const file = path.join(root, 'bad.md');
    writeFileSync(file, ticketText({ Verification: null, Budget: null }));
    const result = await run(['contract', file]);
    assert.equal(result.code, 1);
    assert.deepEqual(result.json, { ok: false, missing: ['verification', 'budget'], contract: null });
  });

  test('invalid values are refused', () => {
    const cases = [
      ['verification', { Verification: 'run the tests' }],
      ['verification', { Verification: '`a` and `b`' }],
      ['verification', { Verification: '`a` and `' }],
      ['verification', { Verification: "`node --test --test-name-pattern 'rounds'`" }],
      ['verification', { Verification: '`echo start; node check.js`' }],
      ['verification', { Verification: '`node -e "a(); b()"`' }],
      ['verification', { Verification: '`pnpm test | tee log`' }],
      ['verification', { Verification: '`pnpm test || true`' }],
      ['verification', { Verification: '`pnpm test & pnpm lint`' }],
      ['verification', { Verification: '`pnpm test &&& pnpm lint`' }],
      ['verification', { Verification: '`test -n "$(node check.js)"`' }],
      ['constraints', { Constraints: 'src/api' }],
      ['constraints', { Constraints: '`a`, src/api' }],
      ['constraints', { Constraints: '`src\\api`' }],
      ['constraints', { Constraints: '`/src`' }],
      ['constraints', { Constraints: '`{protected,db}/**`' }],
      ['constraints', { Constraints: '`protecte?/**`' }],
      ['constraints', { Constraints: '`[p]rotected`' }],
      ['constraints', { Constraints: '`protected//**`' }],
      ['unknown line', { Constraints: '`db/**`,\n`protected/**`' }],
      ['unknown line', { Fallback: 'delete the branch\n```\nx\n```' }],
      ['budget', { Budget: '0 min, 10 lines' }],
      ['budget', { Budget: '111 min, 10 lines' }],
      ['budget', { Budget: '10 min, 0 lines' }],
      ['goal', { Goal: '' }],
    ];
    for (const [field, over] of cases) {
      assert.deepEqual(parseContract(ticketText(over)).missing, [field], JSON.stringify(over));
    }
    assert.deepEqual(parseContract(ticketText({ Constraints: 'none' })).contract.constraints, []);
    assert.equal(parseContract(ticketText({ Budget: '110 min, 1 lines' })).ok, true);
  });

  test('commands joined with && or using double quotes stay valid', () => {
    for (const command of ['pnpm typecheck && pnpm test billing', 'node --test --test-name-pattern "rounds to cents"']) {
      assert.equal(parseContract(ticketText({ Verification: `\`${command}\`` })).contract?.verify, command);
    }
  });

  test('only one Task Contract section outside code blocks counts', () => {
    const good = ticketText();
    assert.equal(parseContract(`${good}\n${good}`).ok, false);
    assert.equal(parseContract(`\`\`\`\n${good}\`\`\`\n`).ok, false);
    assert.equal(parseContract(good.replace('Goal:', 'Goal: x\nGoal:')).ok, false);
  });

  test('globs', () => {
    const hit = (pattern, file) => globToRegExp(pattern).test(file);
    assert.ok(hit('src/api/**', 'src/api/a/b.ts'));
    assert.ok(hit('src/*.ts', 'src/a.ts'));
    assert.ok(!hit('src/*.ts', 'src/a/b.ts'));
    assert.ok(hit('**/*.sql', 'a.sql'));
    assert.ok(hit('**/*.sql', 'db/x/a.sql'));
    assert.ok(hit('migrations', 'migrations/1.sql'));
    assert.ok(hit('migrations/', 'Migrations/1.sql'));
    assert.ok(!hit('migrations', 'migrations2/1.sql'));
    assert.ok(!hit('a.ts', 'aXts'));
    assert.ok(hit('sub/**', 'sub'));
    assert.ok(hit('a/sub/**/', 'a/sub'));
    assert.ok(!hit('sub/**', 'subway'));
  });
});

describe('gates', { concurrency: true }, () => {
  test('all gates pass, also with --branch; git-ignored files are excepted', async () => {
    const repo = makeRepo();
    repo.write('build/out.txt', 'x\n');
    assertGreen(await gateCheck(repo));
    assertGreen(await gateCheck(repo, { extra: ['--branch', 'work'] }), ['clean', 'pushed', 'files', 'diff', 'verify']);
  });

  test('clean: an untracked file and a changed file are red, and stop the rest', async () => {
    const repo = makeRepo();
    repo.write('new dir/new file.txt', 'x\n');
    repo.write('app.txt', 'three\n');
    const result = await gateCheck(repo);
    assertRed(result, 'clean', '2 uncommitted files');
    assert.equal(result.json.gates.length, 1);
    assert.deepEqual(result.json.files.sort(), ['app.txt', 'new dir/new file.txt']);
  });

  test('clean: --ignore paths are excepted', async () => {
    const repo = makeRepo();
    repo.write('STATE.md', 'x\n');
    assertGreen(await gateCheck(repo, { extra: ['--ignore', 'STATE.md'] }));
  });

  test('pushed: a missing branch and an unpushed commit are red', async () => {
    const repo = makeRepo();
    assertRed(await gateCheck(repo, { extra: ['--branch', 'other'] }), 'pushed', 'branch not on origin');
    repo.write('app.txt', 'three\n');
    repo.commit();
    assertRed(await gateCheck(repo, { extra: ['--branch', 'work'] }), 'pushed', 'origin is not at HEAD');
  });

  test('files: a rename out of a protected folder is red', async () => {
    const repo = makeRepo();
    repo.git('mv', 'protected/keep.txt', 'moved.txt');
    repo.commit();
    const result = await gateCheck(repo);
    assertRed(result, 'files', '1 protected files changed');
    assert.deepEqual(result.json.files, ['protected/keep.txt']);
  });

  test('files: a lockfile is still seen, an --ignore path is not judged', async () => {
    const repo = makeRepo();
    repo.write('protected/package-lock.json', '{}\n');
    repo.commit();
    repo.write('protected/keep.txt', 'changed\n');
    const result = await gateCheck(repo, { extra: ['--ignore', 'protected/keep.txt'] });
    assertRed(result, 'files', '1 protected files changed');
    assert.deepEqual(result.json.files, ['protected/package-lock.json']);
  });

  test('files: a change made on the base branch afterwards does not count', async () => {
    const repo = makeRepo();
    repo.git('checkout', '--quiet', 'main');
    repo.write('protected/keep.txt', 'main moved on\n');
    repo.commit();
    const movedBase = repo.git('rev-parse', 'HEAD');
    repo.git('checkout', '--quiet', 'work');
    assertGreen(await gateCheck({ ...repo, base: movedBase }));
  });

  test('diff: over the budget is red, lockfiles and ignored paths are not counted', async () => {
    const repo = makeRepo();
    repo.write('uv.lock', 'x\n'.repeat(50));
    repo.write('STATE.md', 'x\n'.repeat(50));
    repo.commit();
    const extra = ['--ignore', 'STATE.md'];
    assertGreen(await gateCheck(repo, { extra }));
    repo.write('more.txt', 'x\n'.repeat(9));
    repo.commit();
    assertRed(await gateCheck(repo, { extra }), 'diff', '11 lines, budget 10');
  });

  test('diff: a file that git counts as binary is named', async () => {
    const repo = makeRepo();
    repo.write('.gitattributes', 'big.txt -diff\n');
    repo.write('big.txt', 'x\n'.repeat(500));
    repo.commit();
    const result = await gateCheck(repo);
    assertGreen(result);
    assert.equal(result.json.gates[2].detail, '3 lines, budget 10, 1 binary files not counted');
  });

  test('diff: no changed file is red', async () => {
    const repo = makeRepo();
    const result = await gateCheck({ ...repo, base: repo.git('rev-parse', 'HEAD') });
    assertRed(result, 'diff', '0 files changed');
  });

  test('verify: a failing command is red, with the last 40 lines in output only', async () => {
    const repo = makeRepo();
    const script = path.join(repo.dir, 'fail.mjs');
    writeFileSync(script, "for (let i = 1; i <= 100; i++) console.log('secret-' + i);\nprocess.exitCode = 3;\n");
    const result = await gateCheck(repo, { over: { Verification: `\`${NODE} "${script}"\`` } });
    assertRed(result, 'verify', 'exit 3');
    const lines = result.json.output.split('\n');
    assert.equal(lines.length, 40);
    assert.equal(lines.at(-1), 'secret-100');
    assert.ok(!JSON.stringify(result.json.gates).includes('secret'));
  });

  test('verify: at the time limit the child of the command is killed too', async () => {
    const repo = makeRepo();
    const pidFile = path.join(repo.dir, 'child.pid');
    const script = path.join(repo.dir, 'hang.mjs');
    writeFileSync(script, [
      "import { spawn } from 'node:child_process';",
      "import { writeFileSync } from 'node:fs';",
      // On Windows a plain child dies with its parent; detached, only a tree kill reaches it.
      // Elsewhere detached would take it out of the process group that the gate kills.
      "const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'],",
      "  { stdio: 'inherit', windowsHide: true, detached: process.platform === 'win32' });",
      `writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
    ].join('\n'));
    const started = Date.now();
    const result = await check({
      ticket: repo.ticket({ Verification: `\`${NODE} "${script}"\`` }),
      worktree: repo.work,
      base: repo.base,
      timeLimitMs: 8000,
    });
    assert.ok(Date.now() - started < 40_000);
    assert.equal(result.ok, false);
    assert.deepEqual(result.gates.at(-1), { name: 'verify', ok: false, detail: 'time limit reached, budget 5 min' });

    const pid = Number(readFileSync(pidFile, 'utf8'));
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    for (let i = 0; i < 50 && alive(); i += 1) await sleep(100);
    assert.equal(alive(), false, `child ${pid} is still running`);
  });
});

describe('cannot run is exit 2', { concurrency: true }, () => {
  const assertCannot = (result) => {
    assert.equal(result.code, 2, result.stdout);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr.trim().split('\n').length, 1, result.stderr);
  };

  test('bad arguments, unknown base, invalid ticket, not a checkout', async () => {
    const repo = makeRepo();
    const ticket = repo.ticket();
    const args = ['check', ticket, '--worktree', repo.work, '--base', repo.base];
    const plain = mkdtempSync(path.join(root, 'plain-'));
    mkdirSync(path.join(repo.work, 'sub'));
    const cases = [
      [],
      ['contract', path.join(root, 'absent.md')],
      ['check', ticket, '--base', repo.base],
      [...args, '--time-limit', '1'],
      [...args, '--branch'],
      [...args, '--branch', 'bad..name'],
      ['check', ticket, '--worktree', repo.work, '--base', 'no-such-commit'],
      ['check', ticket, '--worktree', repo.work, '--base', '1'.repeat(40)],
      ['check', ticket, '--worktree', repo.work, '--base', repo.base.slice(0, 8)],
      ['check', ticket, '--worktree', repo.work, '--base', 'main'],
      ['check', ticket, '--worktree', plain, '--base', repo.base],
      ['check', ticket, '--worktree', path.join(repo.work, 'sub'), '--base', repo.base],
    ];
    for (const result of await Promise.all(cases.map((c) => run(c)))) assertCannot(result);
    assertCannot(await gateCheck(repo, { over: { Budget: null } }));
  });

  test('the errors name the field problem and the git subcommand', async () => {
    const repo = makeRepo();
    const ticket = await gateCheck(repo, { over: { Budget: '120 min, 10 lines' } });
    assertCannot(ticket);
    assert.match(ticket.stderr, /missing or not valid: budget/);
    const failed = await gateCheck(repo, { extra: ['--branch', 'bad..name'] });
    assertCannot(failed);
    assert.match(failed.stderr, /git check-ref-format failed/);
  });

  test('origin that cannot be reached', async () => {
    const repo = makeRepo();
    repo.git('remote', 'set-url', 'origin', path.join(repo.dir, 'gone.git'));
    assertCannot(await gateCheck(repo, { extra: ['--branch', 'work'] }));
  });

  test('the script still runs when it is reached through a linked folder', async () => {
    const link = path.join(root, 'linked');
    symlinkSync(path.dirname(GATE), link, 'junction');
    const result = await run([], path.join(link, 'gate.mjs'));
    unlinkSync(link); // removes the link only, never what it points to
    assertCannot(result);
  });
});

// Everything in .git can be written by the worker: none of it may turn a red check green.
describe('the git folder of the worker is not trusted', { concurrency: true }, () => {
  const full = (repo, extra = []) => gateCheck(repo, { extra: ['--branch', 'work', ...extra] });
  const file = (repo, name) => path.join(repo.work, name);
  const shellPath = (p) => p.replace(/\\/g, '/');

  for (const flag of ['--skip-worktree', '--assume-unchanged']) {
    test(`a deleted file is seen despite ${flag}`, async () => {
      const repo = makeRepo();
      repo.git('update-index', flag, 'protected/keep.txt');
      rmSync(file(repo, 'protected/keep.txt'));
      assertRed(await gateCheck(repo), 'clean', '1 uncommitted files');
    });
  }

  test('an edit of the same size with its old mtime is seen', async () => {
    const repo = makeRepo();
    repo.git('config', 'core.trustctime', 'false');
    repo.git('config', 'core.checkStat', 'minimal');
    const old = new Date(Date.now() - 100_000);
    utimesSync(file(repo, 'app.txt'), old, old);
    repo.git('status');
    repo.write('app.txt', 'TWO\n');
    utimesSync(file(repo, 'app.txt'), old, old);
    assertRed(await gateCheck(repo), 'clean', '1 uncommitted files');
  });

  test('a sparse checkout does not hide the files it leaves out', async () => {
    const repo = makeRepo();
    repo.git('sparse-checkout', 'set', '--no-cone', '/protected/');
    assert.ok(!existsSync(file(repo, 'app.txt')));
    const result = await gateCheck(repo);
    assertRed(result, 'clean', '2 uncommitted files');
  });

  test('git replace of the base does not hide a protected change', async () => {
    const repo = makeRepo();
    repo.write('protected/keep.txt', 'changed\n');
    repo.commit();
    repo.git('push', '--quiet', 'origin', 'work');
    repo.write('app.txt', 'one\n');
    repo.git('add', '-A');
    const fake = repo.git('commit-tree', repo.git('write-tree'), '-m', 'fake');
    repo.git('reset', '--quiet', 'HEAD');
    repo.git('checkout', '--quiet', 'app.txt');
    repo.git('replace', repo.base, fake);
    assertRed(await full(repo), 'files', '1 protected files changed');
  });

  test('grafts do not hide a protected change', async () => {
    const repo = makeRepo();
    repo.write('protected/keep.txt', 'changed\n');
    repo.commit();
    const bad = repo.git('rev-parse', 'HEAD');
    repo.write('app.txt', 'three\n');
    repo.commit();
    repo.git('push', '--quiet', 'origin', 'work');
    mkdirSync(file(repo, '.git/info'), { recursive: true });
    writeFileSync(file(repo, '.git/info/grafts'), `${repo.base} ${bad}\n${bad}\n`);
    assertRed(await full(repo), 'files', '1 protected files changed');
  });

  test('a clean filter of the checkout neither runs nor hides an edit', async () => {
    const repo = makeRepo();
    const mark = shellPath(path.join(repo.dir, 'ran.txt'));
    mkdirSync(file(repo, '.git/info'), { recursive: true });
    writeFileSync(file(repo, '.git/info/attributes'), 'app.txt filter=x\n');
    repo.git('config', 'filter.x.clean', `echo ran >> "${mark}"; echo two`);
    repo.write('app.txt', 'only in the worktree\n');
    repo.git('add', 'app.txt');
    rmSync(mark, { force: true });
    assertRed(await gateCheck(repo), 'clean', '1 uncommitted files');
    assert.ok(!existsSync(mark), 'the filter ran');
  });

  test('core.fsmonitor and hooks of the checkout do not run', async () => {
    const repo = makeRepo();
    const mark = shellPath(path.join(repo.dir, 'ran.txt'));
    const script = `#!/bin/sh\necho ran >> "${mark}"\nprintf 'tok\\0'\n`;
    const fsmonitor = shellPath(path.join(repo.dir, 'fsm.sh'));
    writeFileSync(fsmonitor, script, { mode: 0o755 });
    writeFileSync(file(repo, '.git/hooks/post-index-change'), script, { mode: 0o755 });
    repo.git('config', 'core.fsmonitor', fsmonitor);
    repo.git('update-index', '--fsmonitor');
    rmSync(mark, { force: true });
    repo.write('app.txt', 'three\n');
    assertRed(await gateCheck(repo), 'clean', '1 uncommitted files');
    assert.ok(!existsSync(mark), 'a program of the checkout ran');
  });

  test('.git/info/exclude does not hide an untracked file', async () => {
    const repo = makeRepo();
    mkdirSync(file(repo, '.git/info'), { recursive: true });
    writeFileSync(file(repo, '.git/info/exclude'), 'extra.txt\n');
    repo.write('extra.txt', 'x\n');
    assertRed(await gateCheck(repo), 'clean', '1 uncommitted files');
  });

  test('a nested repository is red in diff', async () => {
    const repo = makeRepo();
    repo.write('lib/code.txt', 'x\n'.repeat(500));
    const inner = (...args) => execFileSync('git', ['-C', file(repo, 'lib'), '-c', 'user.name=t',
      '-c', 'user.email=t@example.com', ...args], { stdio: 'ignore' });
    inner('init', '--quiet');
    inner('add', '-A');
    inner('commit', '--quiet', '-m', 'x');
    repo.commit();
    const result = await gateCheck(repo);
    assertRed(result, 'diff', '1 nested repository entries changed');
    assert.deepEqual(result.json.files, ['lib']);
  });

  test('a submodule bump under sub/** is red in files', async () => {
    const repo = makeRepo();
    mkdirSync(file(repo, 'sub'));
    repo.git('update-index', '--add', '--cacheinfo', `160000,${repo.base},sub`);
    repo.git('commit', '--quiet', '-m', 'add');
    const base = repo.git('rev-parse', 'HEAD');
    repo.git('update-index', '--cacheinfo', `160000,${base},sub`);
    repo.git('commit', '--quiet', '-m', 'bump');
    const result = await gateCheck({ ...repo, base }, { over: { Constraints: '`sub/**`' } });
    assertRed(result, 'files', '1 protected files changed');
  });
});

describe('honest work stays green', { concurrency: true }, () => {
  test('a linked worktree with CRLF files, unicode and spaces, behind main', async () => {
    const repo = makeRepo();
    repo.git('checkout', '--quiet', 'main');
    repo.write('main-only.txt', 'main moved on\n');
    repo.commit();
    const moved = repo.git('rev-parse', 'HEAD');
    repo.git('config', 'core.autocrlf', 'true');
    const linked = path.join(repo.dir, 'linked tree');
    repo.git('worktree', 'add', '--quiet', linked, 'work');
    assert.ok(readFileSync(path.join(linked, 'app.txt'), 'utf8').includes('\r\n'));
    writeFileSync(path.join(linked, 'n\u00e9w file \u00fc.txt'), 'a\r\nb\r\n');
    execFileSync('git', ['-C', linked, 'add', '-A']);
    execFileSync('git', ['-C', linked, 'commit', '--quiet', '-m', 'x']);
    assertGreen(await gateCheck({ ...repo, work: linked, base: moved }));
  });

  test('a clone that borrows objects, and a relative origin url', async () => {
    const repo = makeRepo();
    const clone = path.join(repo.dir, 'clone');
    execFileSync('git', ['clone', '--quiet', '--shared', '--branch', 'work', repo.work, clone]);
    execFileSync('git', ['-C', clone, 'config', 'remote.origin.url', '../origin.git']);
    assertGreen(await gateCheck({ ...repo, work: clone }, { extra: ['--branch', 'work'] }),
      ['clean', 'pushed', 'files', 'diff', 'verify']);
  });

  test('the gate removes its own git folder', async () => {
    const repo = makeRepo();
    const temp = mkdtempSync(path.join(root, 'temp-'));
    const env = { ...process.env, TEMP: temp, TMP: temp, TMPDIR: temp };
    const args = ['check', repo.ticket(), '--worktree', repo.work, '--base', repo.base];
    assertGreen(await run(args, GATE, { env }));
    assert.deepEqual(readdirSync(temp).filter((name) => name.startsWith('gate-git-')), []);
  });
});

describe('budget and command edges', { concurrency: true }, () => {
  test('a diff of exactly the budget passes, one line more does not', async () => {
    const repo = makeRepo();
    repo.write('more.txt', 'x\n'.repeat(8));
    repo.commit();
    const exact = await gateCheck(repo);
    assertGreen(exact);
    assert.equal(exact.json.gates[2].detail, '10 lines, budget 10');
  });

  test('deleted lines are counted', async () => {
    const repo = makeRepo();
    repo.write('long.txt', 'x\n'.repeat(20));
    repo.commit();
    const base = repo.git('rev-parse', 'HEAD');
    rmSync(path.join(repo.work, 'long.txt'));
    repo.commit();
    assertRed(await gateCheck({ ...repo, base }), 'diff', '20 lines, budget 10');
  });

  test('no lockfile name is counted', async () => {
    const repo = makeRepo();
    for (const name of ['pnpm-lock.yaml', 'package-lock.json', 'yarn.lock', 'bun.lock',
      'uv.lock', 'poetry.lock', 'Cargo.lock']) repo.write(`pkg/${name}`, 'x\n'.repeat(50));
    repo.commit();
    const result = await gateCheck(repo);
    assertGreen(result);
    assert.equal(result.json.gates[2].detail, '2 lines, budget 10');
  });

  test('a background child that holds the pipe does not hold the gate', async () => {
    const repo = makeRepo();
    const pidFile = path.join(repo.dir, 'child.pid');
    const script = path.join(repo.dir, 'leave.mjs');
    writeFileSync(script, [
      "import { spawn } from 'node:child_process';",
      "import { writeFileSync } from 'node:fs';",
      "const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'],",
      `  { stdio: 'inherit', windowsHide: true, detached: true, cwd: ${JSON.stringify(os.tmpdir())} });`,
      `writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
      'child.unref();',
    ].join('\n'));
    const started = Date.now();
    const result = await check({
      ticket: repo.ticket({ Verification: `\`${NODE} "${script}"\`` }),
      worktree: repo.work,
      base: repo.base,
    });
    const took = Date.now() - started;
    process.kill(Number(readFileSync(pidFile, 'utf8')));
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.ok(took < 25_000, `took ${took} ms`);
  });

  test('the time limit of the command is the budget minutes', async (t) => {
    const repo = makeRepo();
    const spy = t.mock.method(globalThis, 'setTimeout');
    await check({ ticket: repo.ticket({ Budget: '7 min, 10 lines' }), worktree: repo.work, base: repo.base });
    assert.ok(spy.mock.calls.some((call) => call.arguments[1] === 7 * 60_000));
  });
});

describe('Windows', { concurrency: true, skip: process.platform !== 'win32' }, () => {
  // As on a machine where nothing has set the variable that stops the search in the current folder.
  const env = () => Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => name.toLowerCase() !== 'nodefaultcurrentdirectoryinexepath'));

  test('a git.exe or node.cmd in the worktree is not used', async () => {
    const repo = makeRepo();
    repo.write('node.cmd', '@exit /b 0\r\n');
    repo.commit();
    copyFileSync(path.join(process.env.SystemRoot, 'System32', 'where.exe'), path.join(repo.work, 'git.exe'));
    const ticket = repo.ticket({ Verification: '`node -e "process.exit(3)"`' });
    // git.exe is untracked on purpose; --ignore keeps the check going to the command.
    const args = ['check', ticket, '--worktree', repo.work, '--base', repo.base, '--ignore', 'git.exe'];
    assertRed(await run(args, GATE, { env: env(), cwd: repo.work }), 'verify', 'exit 3');
  });

  test('a UNC worktree is exit 2', async () => {
    const repo = makeRepo();
    const unc = repo.work.replace(/^([A-Za-z]):/, '\\\\localhost\\$1$$');
    const result = await run(['check', repo.ticket(), '--worktree', unc, '--base', repo.base]);
    assert.equal(result.code, 2, result.stdout);
    assert.match(result.stderr, /UNC/);
  });
});

describe('the command must leave the committed files alone', { concurrency: true }, () => {
  // Runs a check whose command is a script with these lines, run in the worktree.
  async function checkAfter(lines, extra = []) {
    const repo = makeRepo();
    const script = path.join(repo.dir, 'cmd.mjs');
    writeFileSync(script, [
      "import { execFileSync } from 'node:child_process';",
      "import { writeFileSync } from 'node:fs';",
      ...lines,
    ].join('\n'));
    return gateCheck(repo, { over: { Verification: `\`${NODE} "${script}"\`` }, extra });
  }

  test('a rewritten tracked file is red and named', async () => {
    // same size as the committed text
    const result = await checkAfter(["writeFileSync('app.txt', 'TWO\\n');"]);
    assertRed(result, 'verify', 'exit 0, but it changed 1 committed files');
    assert.deepEqual(result.json.files, ['app.txt']);
  });

  test('new untracked and git-ignored files are fine', async () => {
    assertGreen(await checkAfter(["writeFileSync('report.txt', 'x');", "writeFileSync('.cache', 'x');"]));
  });

  test('a change of an --ignore path only is fine', async () => {
    assertGreen(await checkAfter(["writeFileSync('protected/keep.txt', 'state');"], ['--ignore', 'protected/keep.txt']));
  });

  test('a commit made by the command is red', async () => {
    const result = await checkAfter([
      "writeFileSync('app.txt', 'fixed\\n');",
      "execFileSync('git', ['commit', '--quiet', '-am', 'fix']);",
    ]);
    assertRed(result, 'verify', 'exit 0, but it changed 1 committed files');
    assert.deepEqual(result.json.files, ['app.txt']);
  });
});

describe('paths and environment edges', { concurrency: true }, () => {
  test('a rename into a protected folder is red', async () => {
    const repo = makeRepo();
    repo.write('free.txt', 'a\nb\nc\n');
    repo.commit();
    const base = repo.git('rev-parse', 'HEAD');
    repo.git('mv', 'free.txt', 'protected/free.txt');
    repo.commit();
    assertRed(await gateCheck({ ...repo, base }), 'files', '1 protected files changed');
  });

  test('an untracked file inside a submodule is red', async () => {
    const repo = makeRepo();
    repo.write('lib/t.txt', 'x\n');
    const inner = (...args) => execFileSync('git', ['-C', path.join(repo.work, 'lib'), '-c', 'user.name=t',
      '-c', 'user.email=t@example.com', ...args], { stdio: 'ignore' });
    inner('init', '--quiet');
    inner('add', '-A');
    inner('commit', '--quiet', '-m', 'x');
    repo.commit();
    const base = repo.git('rev-parse', 'HEAD');
    repo.write('lib/extra.txt', 'x\n');
    assertRed(await gateCheck({ ...repo, base }), 'clean', '1 uncommitted files');
  });

  test('GIT_DIR of the caller does not change what is checked', async () => {
    const repo = makeRepo();
    const env = { ...process.env, GIT_DIR: path.join(makeRepo().work, '.git') };
    const args = ['check', repo.ticket(), '--worktree', repo.work, '--base', repo.base];
    assertGreen(await run(args, GATE, { env }));
  });
});
