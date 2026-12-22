// Both launchers call this only for an operator-selected repository temp root.
// Print exactly one private path on success. Never use a project-supplied path.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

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

function ensureIgnored(project, scratch, seat) {
  const git = env.MOE_RUNTIME_PROTECTED === '1' ? env.MOE_PROTECTED_GIT : 'git';
  if (!git || (env.MOE_RUNTIME_PROTECTED === '1' && !path.isAbsolute(git))) refused('git');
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
  // Only process.env retains Windows' case-insensitive lookup (Git Bash uses SYSTEMROOT).
  const powershell = win
    ? path.join(process.env.SystemRoot || '', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';
  if (!path.isAbsolute(powershell)) refused('permissions');
  // Use .NET directly. A pwsh or WSL parent can shadow 5.1's ACL modules.
  const psenv = Object.fromEntries(Object.entries(env).filter(([k]) => k.toUpperCase() !== 'PSMODULEPATH'));
  const acl = "$ErrorActionPreference='Stop'; $p='" + dir.replaceAll("'", "''") + "'; " +
    "$a=[Security.AccessControl.DirectorySecurity]::new(); $a.SetAccessRuleProtection($true,$false); " +
    "$a.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.WindowsIdentity]::GetCurrent().User,'FullControl','ContainerInherit,ObjectInherit','None','Allow')); " +
    "[IO.Directory]::SetAccessControl($p,$a); if(![IO.Directory]::GetAccessControl($p).AreAccessRulesProtected){exit 1}";
  const r = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(acl, 'utf16le').toString('base64')],
    { env: psenv, stdio: 'ignore', timeout: 15000, windowsHide: true });
  if (r.status !== 0) refused('permissions');
}

let dir;
try {
  const [root, seat] = process.argv.slice(2);
  if (!seat || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(seat) || /^(con|nul|prn|aux|com\d|lpt\d)$/i.test(seat)) refused('identity');
  const project = fs.realpathSync.native(root);
  if (/[\x00-\x1f\x7f]/.test(project)) refused('path');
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
} catch (error) {
  // Only a fresh, empty directory of this invocation is ours. Never prune peer files.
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
