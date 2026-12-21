import { execFile } from 'node:child_process'
import { join } from 'node:path'

export interface CredentialStore {
  get(target: string, options?: { forWrite: boolean }): Promise<string | null>
  set(target: string, value: string): Promise<void>
  delete(target: string): Promise<void>
}

// Use Windows generic credentials scoped to this machine. The script is static:
// target and UTF-8 session bytes travel only over the child process's pipes.
const windowsScript = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class MetaSheetCredentials {
  const uint Generic = 1, LocalMachine = 2;
  const int NotFound = 1168, MaxCredentialTypes = 7;

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct Credential {
    public uint Flags, Type;
    public string TargetName;
    public IntPtr Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public int CredentialBlobSize;
    public IntPtr CredentialBlob;
    public uint Persist, AttributeCount;
    public IntPtr Attributes, TargetAlias;
    public string UserName;
  }

  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CredRead(string target, uint type, uint flags, out IntPtr result);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CredWrite(ref Credential credential, uint flags);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CredDelete(string target, uint type, uint flags);
  [DllImport("advapi32.dll")]
  static extern void CredFree(IntPtr result);
  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool CredGetSessionTypes(int count, [Out] uint[] persistence);

  public static string Run() {
    string action = Console.ReadLine();
    string target = Console.ReadLine();
    if (action == "prepare") {
      var persistence = new uint[MaxCredentialTypes];
      if (!CredGetSessionTypes(persistence.Length, persistence)) throw new Win32Exception();
      if (persistence[Generic] < LocalMachine) throw new InvalidOperationException();
    }
    if (action == "get" || action == "prepare") {
      IntPtr result;
      if (!CredRead(target, Generic, 0, out result)) {
        int error = Marshal.GetLastWin32Error();
        if (error == NotFound) return "missing";
        throw new Win32Exception(error);
      }
      try {
        var entry = (Credential)Marshal.PtrToStructure(result, typeof(Credential));
        var bytes = new byte[entry.CredentialBlobSize];
        Marshal.Copy(entry.CredentialBlob, bytes, 0, bytes.Length);
        return "value:" + Convert.ToBase64String(bytes);
      } finally {
        CredFree(result);
      }
    }
    if (action == "set") {
      byte[] bytes = Convert.FromBase64String(Console.ReadLine());
      var pinned = GCHandle.Alloc(bytes, GCHandleType.Pinned);
      try {
        var entry = new Credential {
          Type = Generic, TargetName = target, UserName = "metasheet-cli",
          Persist = LocalMachine, CredentialBlobSize = bytes.Length,
          CredentialBlob = pinned.AddrOfPinnedObject()
        };
        if (!CredWrite(ref entry, 0)) throw new Win32Exception();
      } finally {
        Array.Clear(bytes, 0, bytes.Length);
        pinned.Free();
      }
    } else if (action == "delete") {
      if (!CredDelete(target, Generic, 0)) throw new Win32Exception();
    } else {
      throw new ArgumentException();
    }
    return "ok";
  }
}
'@
[Console]::Write([MetaSheetCredentials]::Run())
`

function invoke(action: 'get' | 'prepare' | 'set' | 'delete', target: string, value = ''): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error('系统凭据库不可用。'))
    if (process.platform !== 'win32' || !process.env.SystemRoot || !/^metasheet-cli-[\w.-]+$/.test(target)) {
      return fail()
    }
    const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const child = execFile(powershell, ['-NoProfile', '-NonInteractive', '-Command', windowsScript], {
      windowsHide: true, timeout: 15000, maxBuffer: 16384, encoding: 'utf8',
    }, (error, output) => {
      if (error) return fail()
      if (action === 'get' || action === 'prepare') {
        if (output === 'missing') return resolve(null)
        if (!output.startsWith('value:')) return fail()
        return resolve(Buffer.from(output.slice(6), 'base64').toString('utf8'))
      }
      if (output !== 'ok') return fail()
      resolve(null)
    })
    child.stdin?.on('error', fail)
    child.stdin?.end(`${action}\n${target}\n${Buffer.from(value).toString('base64')}\n`)
  })
}

export const systemCredentialStore: CredentialStore = {
  get: (target, options) => invoke(options?.forWrite ? 'prepare' : 'get', target),
  async set(target, value) {
    await invoke('set', target, value)
  },
  async delete(target) {
    await invoke('delete', target)
  },
}
