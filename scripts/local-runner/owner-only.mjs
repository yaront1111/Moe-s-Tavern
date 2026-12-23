import path from 'node:path';
import { spawnSync } from 'node:child_process';

/** Replace a Windows directory's DACL with inheritable access for the current user only.
 * The caller must resolve or refuse junctions before calling. WSL callers pass a converted Windows path.
 */
export function restrictToOwner(dir) {
  // Only process.env retains Windows' case-insensitive lookup (Git Bash uses SYSTEMROOT).
  const powershell = process.platform === 'win32'
    ? path.join(process.env.SystemRoot || '', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';
  if (!path.isAbsolute(powershell)) return false;
  // Use .NET directly. A pwsh or WSL parent can shadow 5.1's ACL modules.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'PSMODULEPATH'));
  const acl = [
    "$ErrorActionPreference='Stop'",
    "$p='" + dir.replaceAll("'", "''") + "'",
    '$user=[Security.Principal.WindowsIdentity]::GetCurrent().User',
    '$a=[Security.AccessControl.DirectorySecurity]::new()',
    '$a.SetAccessRuleProtection($true,$false)',
    "$rule=[Security.AccessControl.FileSystemAccessRule]::new($user,'FullControl','ContainerInherit,ObjectInherit','None','Allow')",
    '$a.AddAccessRule($rule)',
    '[IO.Directory]::SetAccessControl($p,$a)',
    '$actual=[IO.Directory]::GetAccessControl($p)',
    '$rules=$actual.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])',
    'if (!$actual.AreAccessRulesProtected -or $rules.Count -ne 1 -or $rules[0].IdentityReference -ne $user ' +
      '-or $rules[0].FileSystemRights -ne $rule.FileSystemRights -or $rules[0].AccessControlType -ne $rule.AccessControlType ' +
      '-or $rules[0].InheritanceFlags -ne $rule.InheritanceFlags -or $rules[0].PropagationFlags -ne $rule.PropagationFlags) {exit 1}',
  ].join('; ');
  const r = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(acl, 'utf16le').toString('base64')],
    { env: { ...env, LC_ALL: 'C' }, stdio: 'ignore', timeout: 15000, windowsHide: true });
  return r.status === 0;
}
