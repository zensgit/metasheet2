// Temporary: does what a person does in a console window of somebody else: paste a text, and read the screen.
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

static class Typist {
  [StructLayout(LayoutKind.Explicit, Size = 20)]
  struct Key {
    [FieldOffset(0)] public short Type; [FieldOffset(4)] public int Down; [FieldOffset(8)] public short Repeat;
    [FieldOffset(10)] public short Vk; [FieldOffset(12)] public short Scan; [FieldOffset(14)] public ushort Char; [FieldOffset(16)] public int State;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct Info { public short Width, Height, X, Y, Attributes, Left, Top, Right, Bottom, MaxWidth, MaxHeight; }

  [DllImport("kernel32", SetLastError = true)] static extern bool FreeConsole();
  [DllImport("kernel32", SetLastError = true)] static extern bool AttachConsole(int pid);
  [DllImport("kernel32", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);
  [DllImport("kernel32", SetLastError = true)] static extern bool WriteConsoleInputW(IntPtr input, [In] Key[] keys, int count, out int written);
  [DllImport("kernel32", SetLastError = true)] static extern bool GetNumberOfConsoleInputEvents(IntPtr input, out int count);
  [DllImport("kernel32", SetLastError = true)] static extern bool GetConsoleScreenBufferInfo(IntPtr output, out Info info);
  [DllImport("kernel32", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool ReadConsoleOutputCharacterW(IntPtr output, [Out] char[] text, int length, int at, out int read);
  [DllImport("kernel32")] static extern int GetConsoleOutputCP();
  [DllImport("user32", CharSet = CharSet.Unicode)] static extern short VkKeyScanW(char c);
  [DllImport("user32", CharSet = CharSet.Unicode)] static extern uint MapVirtualKeyW(uint code, uint kind);

  static IntPtr Open(string name) {
    IntPtr handle = CreateFileW(name, 0xC0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
    if (handle == new IntPtr(-1)) throw new Exception(name + " cannot be opened: " + Marshal.GetLastWin32Error());
    return handle;
  }
  static void Press(List<Key> keys, short vk, char c, int state) {
    for (int down = 1; down >= 0; down--)
      keys.Add(new Key { Type = 1, Down = down, Repeat = 1, Vk = vk, Scan = (short)MapVirtualKeyW((uint)vk, 0), Char = c, State = state });
  }
  // The window turns a pasted text into the same key events: one press for each character, the ones that no key has without a key code.
  static void Paste(string text) {
    var keys = new List<Key>();
    foreach (char c in text.Replace("\r\n", "\r").Replace('\n', '\r')) {
      short found = VkKeyScanW(c);
      if (found == -1) Press(keys, 0, c, 0); else Press(keys, (short)(found & 0xff), c, (found & 0x100) != 0 ? 0x10 : 0);
    }
    IntPtr input = Open("CONIN$"); int at = 0;
    while (at < keys.Count) {
      int written; Key[] part = keys.GetRange(at, Math.Min(1000, keys.Count - at)).ToArray();
      if (!WriteConsoleInputW(input, part, part.Length, out written)) throw new Exception("nothing can be typed: " + Marshal.GetLastWin32Error());
      at += written;
    }
  }
  static string Screen() {
    IntPtr output = Open("CONOUT$"); Info info;
    if (!GetConsoleScreenBufferInfo(output, out info)) throw new Exception("the screen cannot be read: " + Marshal.GetLastWin32Error());
    var text = new StringBuilder();
    for (int y = 0; y <= info.Y; y++) {
      var line = new char[info.Width]; int read;
      if (!ReadConsoleOutputCharacterW(output, line, line.Length, y << 16, out read)) throw new Exception("row " + y + " cannot be read: " + Marshal.GetLastWin32Error());
      text.Append(new string(line, 0, read).TrimEnd('\0', ' ')).Append('\n');
    }
    return text.ToString();
  }
  static int Main(string[] args) {
    try {
      string text = args[0] == "paste" ? File.ReadAllText(args[2], Encoding.UTF8) : null;
      Stream answer = Console.OpenStandardOutput();
      FreeConsole();
      if (!AttachConsole(int.Parse(args[1]))) throw new Exception("no console of process " + args[1] + ": " + Marshal.GetLastWin32Error());
      string said = "";
      if (args[0] == "paste") Paste(text); else if (args[0] == "screen") said = Screen(); else said = GetConsoleOutputCP().ToString();
      byte[] bytes = new UTF8Encoding(false).GetBytes(said); answer.Write(bytes, 0, bytes.Length); answer.Flush();
      return 0;
    } catch (Exception error) { File.AppendAllText("C:\\kit\\typist.log", error + "\n"); return 1; }
  }
}
