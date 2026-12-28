// Console entry point for WinGet and Scoop. Resolve the real portable
// directory even when invoked through a package manager's symbolic link.
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

internal static class AdeCli {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern uint GetFinalPathNameByHandle(SafeFileHandle handle, StringBuilder path, uint size, uint flags);

    private static string Location() {
        using (var exe = File.Open(Assembly.GetExecutingAssembly().Location, FileMode.Open, FileAccess.Read,
                                   FileShare.ReadWrite | FileShare.Delete)) {
            var path = new StringBuilder(32768);
            uint n = GetFinalPathNameByHandle(exe.SafeFileHandle, path, (uint)path.Capacity, 0);
            if (n == 0 || n >= path.Capacity) throw new Win32Exception();
            string value = path.ToString();
            if (value.StartsWith(@"\\?\UNC\", StringComparison.OrdinalIgnoreCase))
                value = @"\\" + value.Substring(8);
            else if (value.StartsWith(@"\\?\", StringComparison.Ordinal))
                value = value.Substring(4);
            return Path.GetDirectoryName(value);
        }
    }

    // Pass literal argv through CreateProcess without invoking a command shell.
    private static string Quote(string value) {
        var text = new StringBuilder("\"");
        int slashes = 0;
        foreach (char c in value) {
            if (c == '\\') { slashes++; continue; }
            text.Append('\\', c == '"' ? slashes * 2 + 1 : slashes);
            text.Append(c);
            slashes = 0;
        }
        return text.Append('\\', slashes * 2).Append('"').ToString();
    }

    public static int Main(string[] args) {
        try {
            string root = Location();
            string runtime = Path.Combine(root, "My Mate ADE.exe");
            string script = Path.Combine(root, @"resources\app\scripts\ade-cli.mjs");
            if (!File.Exists(runtime) || !File.Exists(script)) {
                Console.Error.WriteLine("Incomplete My Mate ADE installation. Check the portable package.");
                return 2;
            }
            var cmd = new StringBuilder(Quote(script));
            foreach (string arg in args) cmd.Append(' ').Append(Quote(arg));
            var start = new ProcessStartInfo(runtime, cmd.ToString()) { UseShellExecute = false };
            start.EnvironmentVariables["ELECTRON_RUN_AS_NODE"] = "1";
            // Both console processes receive Ctrl+C. Let the CLI close the host.
            Console.CancelKeyPress += (sender, e) => { e.Cancel = true; };
            using (var child = Process.Start(start)) {
                child.WaitForExit();
                return child.ExitCode;
            }
        } catch (Exception e) {
            Console.Error.WriteLine("My Mate ADE CLI could not start ({0}).", e.GetType().Name);
            return 1;
        }
    }
}
