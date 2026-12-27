// Both launchers call this only for an operator-selected repository temp root.
// `<project> <seat>` prints exactly one private path on success. Never use a project-supplied path.
// `--prune <project> <seat>` frees what ended sessions left in such paths, and prints a line only if it did.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { restrictToOwner } from './local-runner/owner-only.mjs';

const win = process.platform === 'win32';
const env = { ...process.env, LC_ALL: 'C' };
const refused = reason => { throw new Error(reason); };
const directory = (parent, name) => {
  const dir = path.join(parent, name);
  try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  // A pre-existing junction in a checkout must never redirect temp files.
  if (!fs.lstatSync(dir).isDirectory() || fs.realpathSync.native(dir) !== dir) refused('redirect');
  return dir;
};

function gitCommand() {
  const git = env.MOE_RUNTIME_PROTECTED === '1' ? env.MOE_PROTECTED_GIT : 'git';
  if (!git || (env.MOE_RUNTIME_PROTECTED === '1' && !path.isAbsolute(git))) refused('git');
  return git;
}

function ensureIgnored(project, scratch, seat) {
  const git = gitCommand();
  const check = () => spawnSync(git, ['-C', project, 'check-ignore', '-q', '--', '.scratch/' + seat + '/'], {
    env, encoding: 'utf8', timeout: 10000, maxBuffer: 65536,
  });
  const result = check();
  if (result.status === 0) return;
  const nonGit = result.status === 128 && /^fatal: not a git repository\b/.test(result.stderr || '');
  if (!nonGit && result.status !== 1) refused('git');
  // The role guides use a self-ignoring file. Never change an existing rule.
  const ignore = path.join(scratch, '.gitignore');
  try { fs.writeFileSync(ignore, '*\n', { flag: 'wx', mode: 0o600 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  if (!fs.lstatSync(ignore).isFile() || (!nonGit && check().status !== 0)) refused('ignore');
}

function protect(dir) {
  if (!win) {
    fs.chmodSync(dir, 0o700);
    if ((fs.statSync(dir).mode & 0o777) === 0o700) return;
    // DrvFS without metadata reports 0777 even for an owner-only NTFS ACL.
    if (!process.env.WSL_DISTRO_NAME || !/^\/mnt\/[a-z]\//.test(dir)) refused('permissions');
    const converted = spawnSync('/usr/bin/wslpath', ['-w', dir], { encoding: 'utf8', timeout: 10000 });
    if (converted.status !== 0 || !/^[a-z]:\\/i.test(converted.stdout)) refused('permissions');
    dir = converted.stdout.trimEnd();
  }
  if (!restrictToOwner(dir)) refused('permissions');
}

// Frees what a build tool or Git can make again, in the temp folders of sessions that have ended:
// - tagged build caches (https://bford.info/cachedir/) and node_modules;
// - in a plain copy of the project, the files whose content Git has.
// All else stays: notes, scripts, logs, new and changed source files, clones and worktrees. So does a cache or a copy
// that changed in the last MOE_SCRATCH_KEEP_MIN minutes, as a shared command can outlive the session that started it.
// This seat's launcher asks between two CLI runs, so no session of its own is open. A seat that the daemon does not
// list has ended too. Most seats are closed by force and free nothing themselves.
function prune(project, seat) {
  const scratch = path.join(project, '.scratch'), workers = path.join(project, '.moe', 'workers');
  if (!fs.existsSync(scratch) || fs.realpathSync.native(scratch) !== scratch) return;
  os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL); // Other seats build and measure on this machine.
  const minutes = /^\d+$/.test(env.MOE_SCRATCH_KEEP_MIN || '') ? Number(env.MOE_SCRATCH_KEEP_MIN) : 360;
  const before = Date.now() - minutes * 60000, command = gitCommand();
  // The seat waits, without a heartbeat. After 2 minutes the daemon would report it. The next call goes on.
  const until = Date.now() + 60000, late = () => Date.now() > until;
  let freed = 0;

  const git = (args, input, end = '\n') => (spawnSync(command, ['-C', project, ...args], {
    env: { ...env, GIT_NO_LAZY_FETCH: '1' }, input, encoding: 'utf8', maxBuffer: 1 << 28,
  }).stdout || '').split(end).filter(Boolean);
  const tops = git(['ls-tree', '--name-only', '-z', 'HEAD'], '', '\0');

  // One launcher an hour looks at the other seats' folders: many can start together, and a pass reads each copy.
  const pass = path.join(scratch, '.pruned');
  let all = true;
  try { if (Date.now() - fs.statSync(pass).mtimeMs > 3600000) fs.rmdirSync(pass); } catch {}
  try { fs.mkdirSync(pass); } catch { all = false; }

  const ended = name => {
    try { return JSON.parse(fs.readFileSync(path.join(workers, name + '.json'), 'utf8')).status === 'DEAD'; }
    catch (error) { return error.code === 'ENOENT' && fs.existsSync(workers); }
  };
  // Never through a link. Without `clones`, nothing inside another repository either.
  const files = (dir, clones) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    if (!clones && entries.some(entry => entry.name === '.git')) return [];
    return entries.flatMap(entry => {
      const at = path.join(dir, entry.name);
      return entry.isDirectory() ? files(at, clones) : [{ at, stat: fs.lstatSync(at), plain: entry.isFile() }];
    });
  };
  // Not the modification time: tar sets that to the age of the commit.
  const recent = found => found.some(({ stat }) => stat.ctimeMs > before);
  const drop = dir => {
    const found = [{ stat: fs.lstatSync(dir) }, ...files(dir, true)];
    if (recent(found)) return;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    for (const { stat } of found) freed += stat.size;
  };
  // ponytail: raw bytes, so a copy with converted line endings keeps its text files. A filter could run git-lfs.
  const thin = dir => {
    const found = files(dir);
    if (recent(found)) return;
    const plain = found.filter(({ at, plain }) => plain && !/[\r\n]/.test(at));
    const ids = git(['hash-object', '--no-filters', '--stdin-paths'], plain.map(({ at }) => at + '\n').join(''));
    const types = git(['cat-file', '--batch-check=%(objecttype)'], ids.map(id => id + '\n').join(''));
    if (ids.length !== plain.length || types.length !== plain.length) return;
    const known = plain.filter((file, i) => types[i] === 'blob');
    for (const { at, stat } of known) {
      fs.rmSync(at, { force: true, maxRetries: 3 });
      freed += stat.size;
    }
    // Only the folders that this emptied: a clone in the copy needs its own empty ones.
    for (const { at } of known) {
      try { for (let up = path.dirname(at); up.startsWith(dir); up = path.dirname(up)) fs.rmdirSync(up); } catch {}
    }
  };
  const visit = dir => {
    if (late()) return;
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true }), names = new Set(entries.map(entry => entry.name));
      const tagged = () => fs.readFileSync(path.join(dir, 'CACHEDIR.TAG'), 'latin1').startsWith('Signature: 8a477f597d28d172789f06886806bc55');
      if (path.basename(dir) === 'node_modules' || (names.has('CACHEDIR.TAG') && tagged())) return drop(dir);
      for (const entry of entries) if (entry.isDirectory() && entry.name !== '.git') visit(path.join(dir, entry.name));
      if (!late() && tops.filter(name => names.has(name)).length * 2 > tops.length) thin(dir);
    } catch {} // Gone, in use or another user's. The next call tries again.
  };

  const folders = dir => fs.readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name);
  // In random order, so that no seat is always the one that a pass has no time for.
  for (const name of folders(scratch).filter(name => name === seat || (all && ended(name))).sort(() => Math.random() - 0.5)) {
    for (const temp of folders(path.join(scratch, name)).filter(entry => /^tmp-[A-Za-z0-9]{6}$/.test(entry))) {
      // Not the folder itself: it can be this seat's TEMP.
      for (const entry of folders(path.join(scratch, name, temp))) visit(path.join(scratch, name, temp, entry));
    }
  }
  if (freed) process.stdout.write('[OK] Moe agent temp: freed ' + Math.ceil(freed / 2 ** 20) + ' MB of build caches and source copies.\n');
}

let dir;
try {
  const args = process.argv.slice(2), pruning = args[0] === '--prune';
  const [root, seat] = pruning ? args.slice(1) : args;
  if (!seat || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(seat) || /^(con|nul|prn|aux|com\d|lpt\d)$/i.test(seat)) refused('identity');
  const project = fs.realpathSync.native(root);
  if (/[\x00-\x1f\x7f]/.test(project)) refused('path');
  if (pruning) prune(project, seat);
  else {
    // Git's ceiling list has no escaping. A split path would silently expose
    // the control checkout to commands run inside an unpacked source archive.
    if (project.includes(path.delimiter)) refused('git-ceiling');
    const scratch = directory(project, '.scratch');
    const owner = directory(scratch, seat);
    ensureIgnored(project, scratch, seat);
    dir = fs.mkdtempSync(path.join(owner, 'tmp-'));
    if (fs.realpathSync.native(dir) !== dir) refused('redirect');
    protect(dir);
    process.stdout.write(dir);
  }
} catch (error) {
  // Only a fresh, empty directory of this invocation is ours.
  try { if (dir) fs.rmdirSync(dir); } catch {}
  const known = ['identity', 'redirect', 'path', 'permissions', 'git', 'ignore', 'git-ceiling'];
  const reason = known.includes(error.message) ? error.message :
    ['ENOSPC', 'EDQUOT', 'EACCES', 'EPERM', 'EROFS'].includes(error.code) ? error.code : 'directory';
  const advice = reason === 'git-ceiling'
    ? 'Git cannot isolate temp exports in a project path containing "' + path.delimiter + '". Use a different path or MOE_REPO_SCRATCH=0.'
    : 'Check the project .scratch directory, Git ignore rules and free space.';
  process.stderr.write('MOE_AGENT_SCRATCH_FAILED (' + reason + ') ' + advice + '\n');
  process.exitCode = 1;
}
