#!/usr/bin/env node
// Gates of the software factory: the only home of the ticket format and of the checks.
//   node gate.mjs contract <ticket.md>
//   node gate.mjs check <ticket.md> --worktree <dir> --base <commit> [--branch <name>] [--ignore <path>]...
// Exit: 0 passed, 1 not passed, 2 could not run. 2 is never a pass.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Windows: a git.exe or node.cmd in the worktree must not be found before the one on PATH.
process.env.NoDefaultCurrentDirectoryInExePath = '1';

const FIELDS = ['goal', 'verification', 'constraints', 'budget', 'fallback'];
const LOCKFILES = new Set([
  'pnpm-lock.yaml', 'package-lock.json', 'yarn.lock', 'bun.lock',
  'uv.lock', 'poetry.lock', 'Cargo.lock',
]);
const MAX_MINUTES = 110;
const OUTPUT_LINES = 40;
const OUTPUT_BYTES = 64 * 1024;
const GIT_TIMEOUT_MS = 120_000;
const DRAIN_MS = 1000;

// ---------- ticket ----------

// Lines of the "## Task Contract" section(s); a heading inside a fenced code block is not one.
function sections(text) {
  const found = [];
  let current = null;
  let fence = null;
  for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const mark = /^\s*(```|~~~)/.exec(line)?.[1];
    if (!fence && line.startsWith('## ')) {
      current = /^## Task Contract\s*$/.test(line) ? [] : null;
      if (current) found.push(current);
      continue;
    }
    if (mark && (!fence || fence === mark)) fence = fence ? null : mark;
    current?.push(line);
  }
  return found;
}

function parseVerification(value) {
  const spans = [...value.matchAll(/`([^`]*)`/g)];
  if (spans.length !== 1 || value.split('`').length !== 3) return null;
  const command = spans[0][1].trim();
  // cmd.exe (Windows) and sh read ' $ ; | & differently, and | or || can hide a failure: only && joins.
  return /['$;|&]/.test(command.replaceAll('&&', '')) ? null : command || null;
}

function parseConstraints(value) {
  if (/^(none|`none`)\.?$/i.test(value)) return [];
  const spans = [...value.matchAll(/`([^`]*)`/g)].map((m) => m[1].trim());
  // Anything left besides separators could be a path without backticks: refuse it.
  const rest = value.replace(/`[^`]*`/g, '').replace(/[\s,;.]/g, '');
  // Only * and ** are wildcards: a pattern written for another syntax would protect nothing.
  const usable = (p) => p !== '' && !/[\\{}?[\]]/.test(p)
    && !p.replace(/\/$/, '').split('/').some((part) => part === '' || part === '.' || part === '..');
  return spans.length > 0 && rest === '' && spans.every(usable) ? spans : null;
}

function parseBudget(value) {
  const match = /^(\d+)\s*min\s*,\s*(\d+)\s*lines?$/.exec(value);
  if (!match) return null;
  const [minutes, lines] = [Number(match[1]), Number(match[2])];
  return minutes >= 1 && minutes <= MAX_MINUTES && lines >= 1 ? { minutes, lines } : null;
}

export function parseContract(text) {
  const found = sections(text);
  const values = new Map();
  let unknown = false;
  // Two sections or two lines of one field leave it unclear which one counts: invalid.
  for (const line of found.length === 1 ? found[0] : []) {
    const match = /^(Goal|Verification|Constraints|Budget|Fallback):(.*)$/.exec(line);
    if (!match) {
      unknown ||= line.trim() !== '';
      continue;
    }
    const name = match[1].toLowerCase();
    values.set(name, values.has(name) ? '' : match[2].trim());
  }
  const parsed = {
    goal: values.get('goal') || null,
    verification: parseVerification(values.get('verification') ?? ''),
    constraints: parseConstraints(values.get('constraints') ?? ''),
    budget: parseBudget(values.get('budget') ?? ''),
    fallback: values.get('fallback') || null,
  };
  const missing = FIELDS.filter((name) => parsed[name] === null);
  if (unknown) missing.push('unknown line');
  const contract = missing.length > 0 ? null : {
    goal: parsed.goal,
    verify: parsed.verification,
    constraints: parsed.constraints,
    ...parsed.budget,
    fallback: parsed.fallback,
  };
  return { ok: missing.length === 0, missing, contract };
}

// ---------- paths ----------

// A pattern covers the path it matches and everything below that path; `a/**` covers `a` too.
// Case is ignored: on Windows and macOS two spellings are the same file.
export function globToRegExp(pattern) {
  const body = pattern.replace(/\/+$/, '').replace(/(\/\*\*)+$/, '').split(/(\*\*\/|\*\*|\*)/).map((part) => {
    if (part === '**/') return '(?:[^/]*/)*';
    if (part === '**') return '[\\s\\S]*';
    if (part === '*') return '[^/]*';
    return part.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  }).join('');
  return new RegExp(`^${body}(?:/[\\s\\S]*)?$`, 'i');
}

function ignoreMatcher(ignore) {
  const entries = ignore.map((p) => p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, ''));
  return (file) => entries.some((entry) => file === entry || file.startsWith(`${entry}/`));
}

// ---------- git ----------

function git(args, okCodes = [0]) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1' };
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_NAMESPACE',
    'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_GRAFT_FILE', 'GIT_SHALLOW_FILE']) {
    delete env[name];
  }
  const result = spawnSync('git', args, {
    encoding: 'utf8', env, windowsHide: true, timeout: GIT_TIMEOUT_MS, maxBuffer: 256 * 1024 * 1024,
  });
  const name = args.find((arg, i) => !arg.startsWith('-') && !['-C', '-c', '--git-dir', '--work-tree'].includes(args[i - 1]));
  if (result.error) throw new Error(`git ${name} did not run: ${result.error.code}`);
  if (!okCodes.includes(result.status)) {
    throw new Error(`git ${name} failed: ${result.stderr.trim().split('\n')[0]}`);
  }
  return result.stdout;
}

const nul = (text) => text.split('\0').filter((part) => part !== '');

// The only things read through the checkout's own git folder, which the worker can write.
function readCheckout(worktree) {
  const read = (args, okCodes) => git(['-C', worktree, ...args], okCodes).replace(/\r?\n$/, '');
  const [inside, prefix = ''] = read(['rev-parse', '--is-inside-work-tree', '--show-prefix']).split('\n');
  if (inside !== 'true' || prefix !== '') throw new Error('--worktree is not the top folder of a git checkout');
  const head = read(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], [0, 1]);
  if (!head) throw new Error('the checkout has no commit');
  const config = (key) => read(['config', '--get', key], [0, 1]);
  const bool = { true: 'true', yes: 'true', on: 'true', 1: 'true', false: 'false', no: 'false', off: 'false', 0: 'false' };
  const autocrlf = config('core.autocrlf').toLowerCase();
  const eol = config('core.eol').toLowerCase();
  return {
    head,
    commonDir: path.resolve(worktree, read(['rev-parse', '--git-common-dir'])),
    autocrlf: autocrlf === 'input' ? autocrlf : bool[autocrlf],
    eol: ['lf', 'crlf', 'native'].includes(eol) ? eol : undefined,
    url: config('remote.origin.url'),
  };
}

// A git folder of the gate's own that borrows the checkout's objects. Index, config, hooks,
// replace refs, grafts and info/exclude of the checkout are not used.
function ownGit(dir, worktree, checkout) {
  const format = checkout.head.length === 64 ? ['--object-format=sha256'] : [];
  git(['init', '--quiet', '--bare', '--template=', ...format, dir]);

  const objects = path.join(checkout.commonDir, 'objects');
  const borrowed = [objects];
  const alternates = path.join(objects, 'info', 'alternates');
  if (existsSync(alternates)) {
    for (const line of readFileSync(alternates, 'utf8').split(/\r?\n/)) {
      if (line !== '' && !line.startsWith('#')) borrowed.push(path.resolve(objects, line));
    }
  }
  const forward = borrowed.map((folder) => folder.replace(/\\/g, '/'));
  writeFileSync(path.join(dir, 'objects', 'info', 'alternates'), `${forward.join('\n')}\n`);
  const shallow = path.join(checkout.commonDir, 'shallow');
  if (existsSync(shallow)) writeFileSync(path.join(dir, 'shallow'), readFileSync(shallow));

  const settings = [
    'core.bare=false', 'core.commitGraph=false', 'core.fsmonitor=false', 'core.untrackedCache=false',
    'core.sparseCheckout=false', 'core.longpaths=true', 'protocol.ext.allow=never',
    `core.hooksPath=${path.join(dir, 'no-hooks')}`,
    ...(checkout.autocrlf ? [`core.autocrlf=${checkout.autocrlf}`] : []),
    ...(checkout.eol ? [`core.eol=${checkout.eol}`] : []),
  ].flatMap((setting) => ['-c', setting]);
  const own = (args, okCodes) => git(
    ['-C', worktree, '--git-dir', dir, '--work-tree', worktree, ...settings, ...args], okCodes,
  );
  own(['update-ref', '--no-deref', 'HEAD', checkout.head]);
  own(['read-tree', checkout.head]);
  return own;
}

// Uncommitted paths. The index is fresh, so every file is compared by content.
function uncommitted(own) {
  return nul(own(['status', '--porcelain=v1', '-z', '--no-renames',
    '--untracked-files=all', '--ignore-submodules=none'])).map((entry) => entry.slice(3));
}

// Committed files that no longer are what was inspected: a command that repairs files (lint --fix,
// a snapshot update) would otherwise pass on work that is not in the commit.
function changedByCommand(own, dir, worktree, head) {
  const now = git(['-C', worktree, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], [0, 1]).trim();
  // A new index: one that remembers sizes and times could miss a change.
  rmSync(path.join(dir, 'index'), { force: true });
  own(['read-tree', head]);
  const files = nul(own(['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=no',
    '--ignore-submodules=untracked'])).map((entry) => entry.slice(3));
  if (now !== '' && now !== head) {
    files.push(...nul(own(['diff', '--name-only', '-z', '--no-renames', head, now, '--'])));
  }
  return { moved: now !== head, files: [...new Set(files)] };
}

// [{ mode, path }] per changed tree entry; mode is the new one, a rename is two entries.
function changedEntries(own, from, head) {
  const parts = own(['diff', '--raw', '-z', '--no-renames', '--ignore-submodules=none', from, head, '--']).split('\0');
  const entries = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    entries.push({ mode: parts[i].split(' ')[1], path: parts[i + 1] });
  }
  return entries;
}

// [{ lines, paths }] per changed file; a rename has two paths.
function numstat(own, from, head) {
  const parts = own(['diff', '--numstat', '-z', '-M', '--no-ext-diff', '--no-textconv',
    '--ignore-submodules=none', from, head, '--']).split('\0');
  const changes = [];
  for (let i = 0; i < parts.length && parts[i] !== ''; i += 1) {
    const [added, deleted, ...name] = parts[i].split('\t');
    const file = name.join('\t');
    const paths = file === '' ? [parts[i + 1], parts[i + 2]] : [file];
    if (file === '') i += 2;
    // "-": git counts no lines (a binary file, or one that .gitattributes marks as such)
    changes.push({ uncountable: added === '-', lines: (Number(added) || 0) + (Number(deleted) || 0), paths });
  }
  return changes;
}

// A relative local path in remote.origin.url is relative to the checkout.
function remoteUrl(url, worktree) {
  const isRemote = url === '' || url.includes('://') || /^[^/\\]{2,}:/.test(url);
  return isRemote || path.isAbsolute(url) ? url : path.resolve(worktree, url);
}

// ---------- verify ----------

function killTree(child) {
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore', windowsHide: true });
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

function runCommand(command, cwd, timeLimitMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, {
      cwd, shell: true, detached: process.platform !== 'win32', windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let tail = Buffer.alloc(0);
    const keep = (chunk) => { tail = Buffer.concat([tail, chunk]).subarray(-OUTPUT_BYTES); };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);

    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, timeLimitMs);
    // The detached group does not get the signals sent to this process.
    const stop = () => { killTree(child); process.exit(2); };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    const release = () => {
      clearTimeout(timer);
      process.removeListener('SIGINT', stop);
      process.removeListener('SIGTERM', stop);
    };

    child.on('error', (error) => { release(); reject(error); });
    child.on('exit', (code) => {
      release();
      // A background child can hold the pipes open: wait a moment, then stop reading.
      const done = () => {
        clearTimeout(drain);
        child.stdout.destroy();
        child.stderr.destroy();
        const lines = tail.toString('utf8').replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
        resolve({ code, timedOut, output: lines.slice(-OUTPUT_LINES).join('\n') });
      };
      const drain = setTimeout(done, DRAIN_MS);
      child.once('close', done);
    });
  });
}

// ---------- check ----------

// The gates that only read git: clean, pushed, files, diff.
function inspect(own, { gate, extra, contract, head, url, worktree, base, branch, ignore }) {
  const baseCommit = own(['rev-parse', '--verify', '--quiet', `${base}^{commit}`], [0, 1]).trim();
  if (!baseCommit) throw new Error('unknown base commit');
  const from = own(['merge-base', baseCommit, head]).trim();
  const ignored = ignoreMatcher(ignore);

  const dirty = uncommitted(own);
  const loose = dirty.filter((file) => !ignored(file));
  if (!gate('clean', loose.length === 0, `${loose.length} uncommitted files`)) {
    extra.files = loose;
    return false;
  }

  if (branch !== undefined) {
    const ref = `refs/heads/${branch}`;
    own(['check-ref-format', ref]);
    if (!url) throw new Error('the checkout has no remote.origin.url');
    const remote = own(['ls-remote', '--', remoteUrl(url, worktree), ref]).split('\n')
      .map((line) => line.split('\t')).find((cols) => cols[1] === ref)?.[0];
    const detail = !remote ? 'branch not on origin' : remote === head ? 'origin is at HEAD' : 'origin is not at HEAD';
    if (!gate('pushed', remote === head, detail)) return false;
  }

  const entries = changedEntries(own, from, head);
  const patterns = contract.constraints.map(globToRegExp);
  // --ignore paths are the caller's own files (its state file): they are not judged.
  const touched = entries.map((entry) => entry.path)
    .filter((file) => !ignored(file) && patterns.some((pattern) => pattern.test(file)));
  if (!gate('files', touched.length === 0, `${touched.length} protected files changed`)) {
    extra.files = touched;
    return false;
  }

  // A nested repository is one line in the diff, and its content is not in the branch.
  const nested = entries.filter((entry) => entry.mode === '160000').map((entry) => entry.path);
  if (nested.length > 0) {
    extra.files = nested;
    return gate('diff', false, `${nested.length} nested repository entries changed`);
  }
  const uncounted = (file) => ignored(file) || LOCKFILES.has(path.posix.basename(file));
  const counted = numstat(own, from, head).filter((change) => !change.paths.every(uncounted));
  const lines = counted.reduce((sum, change) => sum + change.lines, 0);
  const small = counted.length > 0 && lines <= contract.lines;
  const binary = counted.filter((change) => change.uncountable).length;
  const size = counted.length === 0 ? '0 files changed'
    : `${lines} lines, budget ${contract.lines}${binary > 0 ? `, ${binary} binary files not counted` : ''}`;
  return gate('diff', small, size);
}

// cmd.exe cannot start in a UNC folder: it would run the command somewhere else.
function refuseUnc(folder) {
  const unc = (p) => /^[\\/]{2}/.test(p);
  if (process.platform === 'win32' && (unc(folder) || unc(realpathSync.native(folder)))) {
    throw new Error('--worktree is a UNC path');
  }
}

// timeLimitMs replaces the budget minutes; only callers of this function (tests) can set it.
export async function check({ ticket, worktree, base, branch, ignore = [], timeLimitMs }) {
  const parsed = parseContract(readFileSync(ticket, 'utf8'));
  if (!parsed.ok) throw new Error(`ticket fields missing or not valid: ${parsed.missing.join(', ')}`);
  const { contract } = parsed;
  // A name (a branch, a short id) can be made to point elsewhere; a full id cannot.
  if (!/^([0-9a-f]{40}|[0-9a-f]{64})$/i.test(base)) throw new Error('--base is not a full commit id');
  refuseUnc(worktree);
  const top = path.resolve(worktree);
  const checkout = readCheckout(top);

  const gates = [];
  const extra = {};
  const gate = (name, ok, detail) => { gates.push({ name, ok, detail }); return ok; };
  const result = () => ({ ok: gates.every((g) => g.ok), gates, ...extra });

  const dir = mkdtempSync(path.join(os.tmpdir(), 'gate-git-'));
  const remove = () => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // a folder left in the temp folder must not change the result
    }
  };
  process.once('exit', remove); // a signal during the command ends the process without `finally`
  try {
    const own = ownGit(dir, top, checkout);
    const passed = inspect(own, {
      gate, extra, contract, head: checkout.head, url: checkout.url, worktree: top, base, branch, ignore,
    });
    if (!passed) return result();

    const run = await runCommand(contract.verify, top, timeLimitMs ?? contract.minutes * 60_000);
    if (run.output !== '') extra.output = run.output;
    let ok = !run.timedOut && run.code === 0;
    let how = run.timedOut ? `time limit reached, budget ${contract.minutes} min`
      : run.code === null ? 'ended by a signal' : `exit ${run.code}`;
    if (ok) {
      const after = changedByCommand(own, dir, top, checkout.head);
      const ignored = ignoreMatcher(ignore);
      const changed = after.files.filter((file) => !ignored(file));
      if (after.moved || changed.length > 0) {
        ok = false;
        how = `${how}, but it changed ${changed.length} committed files`;
        extra.files = changed;
      }
    }
    gate('verify', ok, how);
    return result();
  } finally {
    process.removeListener('exit', remove);
    remove();
  }
}

// ---------- command line ----------

function parseArgs(argv) {
  const [command, ticket, ...rest] = argv;
  if (!['contract', 'check'].includes(command) || !ticket) {
    throw new Error('usage: gate.mjs contract <ticket.md> | check <ticket.md> --worktree <dir> --base <commit> [--branch <name>] [--ignore <path>]...');
  }
  const options = { ticket, ignore: [] };
  for (let i = 0; i < rest.length; i += 2) {
    const [flag, value] = [rest[i], rest[i + 1]];
    const known = command === 'check' && ['--worktree', '--base', '--branch', '--ignore'].includes(flag);
    if (!known || !value || value.startsWith('--')) throw new Error(`bad argument: ${flag}`);
    const name = flag.slice(2);
    if (name === 'ignore') options.ignore.push(value);
    else if (options[name] !== undefined) throw new Error(`given twice: ${flag}`);
    else options[name] = value;
  }
  if (command === 'check' && (!options.worktree || !options.base)) {
    throw new Error('check needs --worktree and --base');
  }
  return { command, options };
}

async function main(argv) {
  process.exitCode = 2; // whatever ends this process early must not look like a pass
  const { command, options } = parseArgs(argv);
  const result = command === 'contract'
    ? parseContract(readFileSync(options.ticket, 'utf8'))
    : await check(options);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exitCode = result.ok ? 0 : 1;
}

function fail(error) {
  process.stderr.write(`gate: ${String(error?.message ?? error).replace(/\s*[\r\n]+\s*/g, ' ')}\n`);
  process.exit(2);
}

// realpath: an installed skill folder is often a link, and a missed match would exit 0.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.on('uncaughtException', fail);
  main(process.argv.slice(2)).catch(fail);
}
