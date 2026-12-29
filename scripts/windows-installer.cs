using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

internal static class NativeMethods
{
    [DllImport("user32.dll")]
    internal static extern bool SetProcessDPIAware();

    [DllImport("user32.dll", CharSet = CharSet.Auto, SetLastError = true)]
    internal static extern IntPtr SendMessageTimeout(
        IntPtr hWnd,
        uint Msg,
        UIntPtr wParam,
        string lParam,
        uint fuFlags,
        uint uTimeout,
        out UIntPtr lpdwResult);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    internal static extern uint GetLongPathName(string shortPath, StringBuilder longPath, uint bufferSize);

    internal static string NormalizeLongPath(string path)
    {
        string full = Path.GetFullPath(path);
        try
        {
            StringBuilder sb = new StringBuilder(1024);
            uint len = GetLongPathName(full, sb, (uint)sb.Capacity);
            if (len >= sb.Capacity)
            {
                sb = new StringBuilder((int)len + 1);
                len = GetLongPathName(full, sb, (uint)sb.Capacity);
            }
            if (len > 0 && len < sb.Capacity) return sb.ToString();
        }
        catch { }
        return full;
    }

    internal static void BroadcastEnvironmentChange()
    {
        try
        {
            UIntPtr result;
            SendMessageTimeout(new IntPtr(0xffff), 0x001A, UIntPtr.Zero, "Environment", 0x0002, 2000, out result);
        }
        catch { }
    }
}

internal static class InstallerShared
{
    internal const string UninstallRegKey = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\MyMateADE";
    internal const string ExeName = "My Mate ADE.exe";
    internal const string UninstallerName = "Uninstall My Mate ADE.exe";
    internal const string IconName = "My Mate ADE.ico";

    internal static string DefaultInstallDir()
    {
        try
        {
            using (RegistryKey key = Registry.CurrentUser.OpenSubKey(UninstallRegKey, false))
            {
                if (key != null)
                {
                    string existing = key.GetValue("InstallLocation") as string;
                    if (!string.IsNullOrWhiteSpace(existing))
                    {
                        return existing.Trim();
                    }
                }
            }
        }
        catch { }
        string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        return Path.Combine(localAppData, "Programs", "My Mate ADE");
    }

    internal static List<Process> FindProcessesInDirectory(string targetDir)
    {
        List<Process> found = new List<Process>();
        if (string.IsNullOrWhiteSpace(targetDir) || !Directory.Exists(targetDir))
        {
            return found;
        }
        string prefix = NativeMethods.NormalizeLongPath(targetDir).TrimEnd('\\') + "\\";
        int selfId = Process.GetCurrentProcess().Id;
        foreach (Process proc in Process.GetProcesses())
        {
            bool keep = false;
            try
            {
                if (proc.Id == selfId) continue;
                string file = proc.MainModule != null ? proc.MainModule.FileName : null;
                if (!string.IsNullOrEmpty(file))
                {
                    string normalized = NativeMethods.NormalizeLongPath(file);
                    if (normalized.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
                    {
                        found.Add(proc);
                        keep = true;
                    }
                }
            }
            catch { }
            finally
            {
                if (!keep) proc.Dispose();
            }
        }
        return found;
    }

    // Closing an ADE window can leave the tray host and its tunnel running.
    // Never force-kill an active host, even during a silent upgrade.
    internal static bool RequireIdle(string targetDir, bool silent, IWin32Window owner)
    {
        List<Process> running = FindProcessesInDirectory(targetDir);
        if (running.Count == 0) return true;
        foreach (Process process in running) process.Dispose();
        if (!silent) MessageBox.Show(owner, "此安装仍在使用中。请先保存任务，确认可在电脑前恢复连接，再从托盘退出 ADE。未中断现有连接。",
            "My Mate ADE", MessageBoxButtons.OK, MessageBoxIcon.Information);
        return false;
    }

    internal static void CreateShortcut(string lnkPath, string targetPath, string workingDir, string iconPath, string description)
    {
        string parent = Path.GetDirectoryName(lnkPath);
        if (!string.IsNullOrEmpty(parent)) Directory.CreateDirectory(parent);
        Type shellType = Type.GetTypeFromProgID("WScript.Shell");
        if (shellType == null) return;
        object shell = Activator.CreateInstance(shellType);
        object shortcut = shellType.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, shell, new object[] { lnkPath });
        Type scType = shortcut.GetType();
        scType.InvokeMember("TargetPath", BindingFlags.SetProperty, null, shortcut, new object[] { targetPath });
        scType.InvokeMember("WorkingDirectory", BindingFlags.SetProperty, null, shortcut, new object[] { workingDir });
        if (!string.IsNullOrEmpty(iconPath) && File.Exists(iconPath))
        {
            scType.InvokeMember("IconLocation", BindingFlags.SetProperty, null, shortcut, new object[] { iconPath + ",0" });
        }
        scType.InvokeMember("Description", BindingFlags.SetProperty, null, shortcut, new object[] { description });
        scType.InvokeMember("Save", BindingFlags.InvokeMethod, null, shortcut, null);
    }

    internal static void UpdateUserPath(string installDir, bool add)
    {
        string target = Path.GetFullPath(installDir).TrimEnd('\\');
        using (RegistryKey envKey = Registry.CurrentUser.OpenSubKey("Environment", true))
        {
            if (envKey == null) return;
            string raw = envKey.GetValue("Path", "", RegistryValueOptions.DoNotExpandEnvironmentNames) as string ?? "";
            string[] parts = raw.Split(new char[] { ';' }, StringSplitOptions.RemoveEmptyEntries);
            List<string> kept = new List<string>();
            bool exists = false;
            foreach (string p in parts)
            {
                string trimmed = p.Trim();
                if (trimmed.Length == 0) continue;
                string normalized = trimmed.TrimEnd('\\');
                if (string.Equals(normalized, target, StringComparison.OrdinalIgnoreCase))
                {
                    exists = true;
                    if (add) kept.Add(trimmed);
                }
                else
                {
                    kept.Add(trimmed);
                }
            }
            if (add && !exists)
            {
                kept.Add(target);
            }
            string updated = string.Join(";", kept.ToArray());
            if (!string.Equals(updated, raw, StringComparison.Ordinal))
            {
                RegistryValueKind kind = updated.IndexOf('%') >= 0 ? RegistryValueKind.ExpandString : RegistryValueKind.String;
                envKey.SetValue("Path", updated, kind);
                NativeMethods.BroadcastEnvironmentChange();
            }
        }
    }
}

#if UNINSTALLER
internal static class UninstallProgram
{
    [STAThread]
    private static int Main(string[] args)
    {
        NativeMethods.SetProcessDPIAware();
        Application.EnableVisualStyles();
        bool silent = false;
        foreach (string arg in args)
        {
            if (string.Equals(arg, "/S", StringComparison.OrdinalIgnoreCase) ||
                string.Equals(arg, "--silent", StringComparison.OrdinalIgnoreCase))
            {
                silent = true;
            }
        }

        string exePath = Assembly.GetExecutingAssembly().Location;
        string installDir = Path.GetDirectoryName(exePath);
        if (string.IsNullOrEmpty(installDir) || !File.Exists(Path.Combine(installDir, InstallerShared.ExeName)))
        {
            if (!silent)
            {
                MessageBox.Show("未找到有效的 My Mate ADE 安装目录。", "卸载 My Mate ADE", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
            return 1;
        }

        if (!silent)
        {
            DialogResult confirm = MessageBox.Show(
                "确定要卸载 My Mate ADE 吗？\n\n安装目录：" + installDir + "\n（您的会话、项目配置与手机配对数据将安全保留在 %APPDATA%\\My Mate ADE 中）",
                "卸载 My Mate ADE",
                MessageBoxButtons.YesNo,
                MessageBoxIcon.Question);
            if (confirm != DialogResult.Yes) return 0;
        }

        if (!InstallerShared.RequireIdle(installDir, silent, null)) return 2;

        try
        {
            string desktopLnk = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), "My Mate ADE.lnk");
            if (File.Exists(desktopLnk)) File.Delete(desktopLnk);
            string startDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), "My Mate ADE");
            if (Directory.Exists(startDir)) Directory.Delete(startDir, true);
        }
        catch { }

        try { InstallerShared.UpdateUserPath(installDir, false); } catch { }
        try { Registry.CurrentUser.DeleteSubKeyTree(InstallerShared.UninstallRegKey, false); } catch { }

        try
        {
            string cmdArgs = "/c ping 127.0.0.1 -n 2 > nul & rmdir /s /q \"" + installDir + "\"";
            ProcessStartInfo psi = new ProcessStartInfo("cmd.exe", cmdArgs);
            psi.CreateNoWindow = true;
            psi.UseShellExecute = false;
            psi.WorkingDirectory = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            Process.Start(psi);
        }
        catch { }

        if (!silent)
        {
            MessageBox.Show("My Mate ADE 已卸载完成。", "卸载 My Mate ADE", MessageBoxButtons.OK, MessageBoxIcon.Information);
        }
        return 0;
    }
}
#else
internal sealed class SetupOptions
{
    public bool Silent;
    public bool Rollback;
    public bool Sandbox;
    public bool ExplicitDirectory;
    public string TargetDir = InstallerShared.DefaultInstallDir();
    public bool CreateDesktopShortcut = true;
    public bool CreateStartMenuAndPath = true;
    public bool WriteRegistry = true;
    public bool LaunchAfterInstall = true;
    public bool LaunchExplicitlySet;

    public static SetupOptions Parse(string[] args)
    {
        SetupOptions o = new SetupOptions();
        foreach (string raw in args)
        {
            if (string.IsNullOrWhiteSpace(raw)) continue;
            string a = raw.Trim();
            if (string.Equals(a, "/S", StringComparison.OrdinalIgnoreCase) ||
                string.Equals(a, "--silent", StringComparison.OrdinalIgnoreCase))
            {
                o.Silent = true;
            }
            else if (string.Equals(a, "/ROLLBACK", StringComparison.OrdinalIgnoreCase))
            {
                o.Rollback = true;
                o.Silent = true;
            }
            else if (string.Equals(a, "/SANDBOX", StringComparison.OrdinalIgnoreCase))
            {
                o.Silent = true;
                o.Sandbox = true;
                o.CreateDesktopShortcut = false;
                o.CreateStartMenuAndPath = false;
                o.WriteRegistry = false;
                o.LaunchAfterInstall = false;
                o.LaunchExplicitlySet = true;
            }
            else if (string.Equals(a, "/NOSHORTCUT", StringComparison.OrdinalIgnoreCase))
            {
                o.CreateDesktopShortcut = false;
                o.CreateStartMenuAndPath = false;
            }
            else if (string.Equals(a, "/NOREG", StringComparison.OrdinalIgnoreCase))
            {
                o.WriteRegistry = false;
            }
            else if (string.Equals(a, "/NOLAUNCH", StringComparison.OrdinalIgnoreCase))
            {
                o.LaunchAfterInstall = false;
                o.LaunchExplicitlySet = true;
            }
            else if (string.Equals(a, "/LAUNCH", StringComparison.OrdinalIgnoreCase))
            {
                o.LaunchAfterInstall = true;
                o.LaunchExplicitlySet = true;
            }
            else if (a.StartsWith("/D=", StringComparison.OrdinalIgnoreCase))
            {
                o.ExplicitDirectory = true;
                o.TargetDir = a.Substring(3).Trim('"');
            }
            else if (a.StartsWith("--dir=", StringComparison.OrdinalIgnoreCase))
            {
                o.ExplicitDirectory = true;
                o.TargetDir = a.Substring(6).Trim('"');
            }
        }
        if (o.Sandbox || o.Rollback) o.LaunchAfterInstall = false;
        if (o.Silent && !o.LaunchExplicitlySet)
        {
            o.LaunchAfterInstall = false;
        }
        return o;
    }
}

internal static class SetupEngine
{
    private static void CheckTree(string dir, bool allowEmpty)
    {
        if (!Directory.Exists(dir)) {
            if (allowEmpty && !File.Exists(dir)) return;
            throw new InvalidOperationException("找不到要恢复的安装目录。");
        }
        if ((File.GetAttributes(dir) & FileAttributes.ReparsePoint) != 0)
            throw new InvalidOperationException("安装目录不能是链接。");
        if (allowEmpty && Directory.GetFileSystemEntries(dir).Length == 0) return;
        if (!File.Exists(Path.Combine(dir, InstallerShared.ExeName)) ||
            !File.Exists(Path.Combine(dir, @"resources\app\package.json")) ||
            !File.Exists(Path.Combine(dir, @"resources\app\dist\main.js")))
            throw new InvalidOperationException("目录含其他文件，无法确认属于 ADE。请另选空目录。");
        if (!InstallerShared.RequireIdle(dir, true, null))
            throw new InvalidOperationException("此安装正在使用。请先保存任务并从托盘退出。");
    }

    private const string RecoveryHash = ".ade-previous.sha256";

    // A rollback never executes anything from an unchecked backup. Include
    // the CLI, shell, native libraries, relay override and even extra files.
    // This protects against drift, not an attacker with write access to both.
    private static string TreeHash(string root)
    {
        List<string> files = new List<string>();
        Stack<string> todo = new Stack<string>();
        todo.Push(root);
        while (todo.Count != 0) {
            foreach (string child in Directory.GetFileSystemEntries(todo.Pop())) {
                FileAttributes attrs = File.GetAttributes(child);
                if ((attrs & FileAttributes.ReparsePoint) != 0)
                    throw new InvalidOperationException("安装目录中包含链接，无法安全切换。");
                if ((attrs & FileAttributes.Directory) != 0) todo.Push(child);
                else if (!String.Equals(child, Path.Combine(root, RecoveryHash), StringComparison.OrdinalIgnoreCase))
                    files.Add(child);
            }
        }
        files.Sort(StringComparer.Ordinal);
        using (SHA256 sha = SHA256.Create())
        using (MemoryStream list = new MemoryStream())
        using (BinaryWriter writer = new BinaryWriter(list, Encoding.UTF8)) {
            foreach (string path in files) {
                writer.Write(path.Substring(root.Length+1));
                using (FileStream file = File.OpenRead(path)) writer.Write(sha.ComputeHash(file));
            }
            writer.Flush();
            return BitConverter.ToString(sha.ComputeHash(list.ToArray())).Replace("-", "");
        }
    }

    private static string InstalledVersion(string dir)
    {
        string json = File.ReadAllText(Path.Combine(dir, @"resources\app\package.json"));
        Match version = Regex.Match(json, @"""version""\s*:\s*""(\d+\.\d+\.\d+)""");
        if (!version.Success) throw new InvalidOperationException("无法确定已安装的 ADE 版本。");
        return version.Groups[1].Value;
    }

    private static void VerifyStage(string stage)
    {
        ProcessStartInfo info = new ProcessStartInfo(Path.Combine(stage, "ade.exe"), "verify-install --json");
        info.WorkingDirectory = stage;
        info.CreateNoWindow = true;
        info.UseShellExecute = false;
        info.EnvironmentVariables.Remove("NODE_OPTIONS");
        info.EnvironmentVariables.Remove("NODE_PATH");
        using (Process check = Process.Start(info))
        {
            if (check == null || !check.WaitForExit(120000) || check.ExitCode != 0)
                throw new InvalidOperationException("新版本的文件、配对或任务恢复自检失败。未切换原安装。");
        }
    }

    private const string LocalRelay = @"resources\app\hosted-relay.local.json";

    // The current machine setting wins in both directions, including a
    // deliberate removal. Never write through a link in an older install.
    private static void CarryRelay(string source, string destination, bool rollback, string nonce)
    {
        string local = Path.Combine(source, LocalRelay);
        string carried = Path.Combine(destination, LocalRelay);
        if (File.Exists(local)) {
            if ((File.GetAttributes(local) & FileAttributes.ReparsePoint) != 0)
                throw new InvalidOperationException("个人中继配置是链接，无法安全切换。");
            string next = carried + ".new-" + nonce;
            try {
                File.Copy(local, next, false);
                if (File.Exists(carried)) File.Replace(next, carried, null);
                else File.Move(next, carried);
            } finally {
                if (File.Exists(next)) File.Delete(next);
            }
        } else if (rollback && File.Exists(carried)) {
            File.Delete(carried);
        }
    }

    internal static void RunInstall(SetupOptions opts, Action<int, string> reportProgress)
    {
        string target = Path.GetFullPath(opts.TargetDir).TrimEnd('\\');
        if (String.IsNullOrWhiteSpace(target) || target.EndsWith(":") || Path.GetDirectoryName(target) == null)
            throw new InvalidOperationException("请指定独立的 ADE 安装目录。");
        if (opts.Sandbox && (!opts.ExplicitDirectory || !Path.IsPathRooted(opts.TargetDir)))
            throw new InvalidOperationException("隔离安装需要显式指定绝对路径。");
        CheckTree(target, !opts.Rollback);
        string previous = target + ".previous";
        string nonce = Guid.NewGuid().ToString("N");
        string stage = opts.Rollback ? previous : target + ".install-" + nonce;
        string retained = target + ".retained-" + nonce;
        long total = 0;
        if (opts.Rollback)
        {
            CheckTree(previous, false);
            string marker = Path.Combine(target, RecoveryHash);
            if (!File.Exists(marker) || (File.GetAttributes(marker) & FileAttributes.ReparsePoint) != 0 ||
                    File.ReadAllText(marker).Trim() != TreeHash(previous))
                throw new InvalidOperationException("回退目录缺失、已被修改或校验失败，未替换当前安装。");
            InstalledVersion(previous);
        }
        else
        {
            if (Directory.Exists(stage)) throw new IOException("临时目录已存在。");
            Directory.CreateDirectory(stage);
            try
            {
                total = Extract(stage, reportProgress);
                if (reportProgress != null) reportProgress(93, "正在检查版本、配对和任务恢复…");
                if (InstalledVersion(stage) != BuildMeta.AppVersion) throw new InvalidOperationException("安装包版本不匹配。");
                VerifyStage(stage);
            }
            catch
            {
                try { Directory.Delete(stage, true); } catch { }
                throw;
            }
        }
        // The user store is outside the program tree. Keep an existing personal
        // relay override local to the machine, never in the public payload.
        CheckTree(target, !opts.Rollback);
        if (Directory.Exists(target) && File.Exists(Path.Combine(target, InstallerShared.ExeName))) {
            string marker = Path.Combine(stage, RecoveryHash);
            if (File.Exists(marker)) File.Delete(marker);
            using (StreamWriter file = new StreamWriter(new FileStream(marker, FileMode.CreateNew, FileAccess.Write)))
                file.WriteLine(TreeHash(target));
            if (!opts.Rollback) CarryRelay(target, stage, false, nonce);
        }
        CheckTree(target, !opts.Rollback);
        bool backedUp = false, activated = false, rotated = false;
        try
        {
            if (!opts.Rollback && Directory.Exists(previous))
            {
                CheckTree(previous, false);
                Directory.Move(previous, retained);
                rotated = true;
            }
            if (Directory.Exists(target))
            {
                if (!opts.Rollback && Directory.GetFileSystemEntries(target).Length == 0) Directory.Delete(target);
                else {
                    Directory.Move(target, opts.Rollback ? retained : previous);
                    backedUp = true;
                }
            }
            Directory.Move(stage, target);
            activated = true;
            if (opts.Rollback)
            {
                Directory.Move(retained, previous);
                try { CarryRelay(previous, target, true, nonce); }
                catch {
                    Directory.Move(previous, retained);
                    throw;
                }
                if (opts.WriteRegistry) {
                    try {
                        using (RegistryKey key = Registry.CurrentUser.OpenSubKey(InstallerShared.UninstallRegKey, true)) {
                            if (key != null && String.Equals(key.GetValue("InstallLocation") as string, target, StringComparison.OrdinalIgnoreCase))
                                key.SetValue("DisplayVersion", InstalledVersion(target), RegistryValueKind.String);
                        }
                    } catch (Exception e) { Console.Error.WriteLine(e.Message); }
                }
                return;
            }
            Register(opts, target, total, reportProgress);
        }
        catch
        {
            // Do not delete either tree on a failed swap. Restoring the exact
            // original directory also restores its original client and relay.
            if (activated) Directory.Move(target, stage);
            if (backedUp) Directory.Move(opts.Rollback ? retained : previous, target);
            if (rotated) Directory.Move(retained, previous);
            throw;
        }
    }

    private static long Extract(string fullTarget, Action<int, string> reportProgress)
    {
        string fullPrefix = fullTarget.TrimEnd('\\') + "\\";
        Directory.CreateDirectory(fullTarget);

        long totalBytes = 0;
        Assembly asm = Assembly.GetExecutingAssembly();
        using (Stream payload = asm.GetManifestResourceStream("payload.zip"))
        {
            if (payload == null) throw new InvalidOperationException("安装包内缺少 payload.zip 资源。");
            using (ZipArchive zip = new ZipArchive(payload, ZipArchiveMode.Read))
            {
                int total = Math.Max(1, zip.Entries.Count);
                int index = 0;
                byte[] buffer = new byte[81920];
                foreach (ZipArchiveEntry entry in zip.Entries)
                {
                    index++;
                    string rel = entry.FullName.Replace('/', '\\').TrimStart('\\');
                    if (rel.Length == 0) continue;
                    string dest = Path.GetFullPath(Path.Combine(fullTarget, rel));
                    if (!dest.StartsWith(fullPrefix, StringComparison.OrdinalIgnoreCase))
                    {
                        throw new InvalidOperationException("拒绝越界解压路径: " + entry.FullName);
                    }
                    if (entry.FullName.EndsWith("/") || entry.FullName.EndsWith("\\"))
                    {
                        Directory.CreateDirectory(dest);
                        continue;
                    }
                    string dir = Path.GetDirectoryName(dest);
                    if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                    if (File.Exists(dest))
                    {
                        FileAttributes attrs = File.GetAttributes(dest);
                        if ((attrs & FileAttributes.ReadOnly) != 0)
                        {
                            File.SetAttributes(dest, attrs & ~FileAttributes.ReadOnly);
                        }
                    }
                    using (Stream src = entry.Open())
                    using (FileStream dst = new FileStream(dest, FileMode.Create, FileAccess.Write, FileShare.None))
                    {
                        int read;
                        while ((read = src.Read(buffer, 0, buffer.Length)) > 0)
                        {
                            dst.Write(buffer, 0, read);
                            totalBytes += read;
                        }
                    }
                    if (reportProgress != null && (index == 1 || index == total || index % 5 == 0))
                    {
                        int pct = Math.Min(92, (int)((index * 92L) / total));
                        reportProgress(pct, string.Format("正在安装文件 ({0}/{1}): {2}", index, total, entry.Name));
                    }
                }
            }
        }

        using (Stream uninst = asm.GetManifestResourceStream("uninstaller.exe"))
        {
            if (uninst != null)
            {
                string uninstDest = Path.Combine(fullTarget, InstallerShared.UninstallerName);
                if (File.Exists(uninstDest))
                {
                    FileAttributes attrs = File.GetAttributes(uninstDest);
                    if ((attrs & FileAttributes.ReadOnly) != 0)
                    {
                        File.SetAttributes(uninstDest, attrs & ~FileAttributes.ReadOnly);
                    }
                }
                using (FileStream fs = new FileStream(uninstDest, FileMode.Create, FileAccess.Write, FileShare.None))
                {
                    uninst.CopyTo(fs);
                }
            }
        }

        return totalBytes;
    }

    private static void Register(SetupOptions opts, string fullTarget, long totalBytes, Action<int, string> reportProgress)
    {
        string appExe = Path.Combine(fullTarget, InstallerShared.ExeName);
        string iconPath = Path.Combine(fullTarget, InstallerShared.IconName);
        string uninstExe = Path.Combine(fullTarget, InstallerShared.UninstallerName);

        if (opts.CreateDesktopShortcut)
        {
            if (reportProgress != null) reportProgress(95, "正在创建桌面快捷方式...");
            string desktopLnk = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), "My Mate ADE.lnk");
            InstallerShared.CreateShortcut(desktopLnk, appExe, fullTarget, iconPath, "My Mate ADE 多智能体开发工作台");
        }

        if (opts.CreateStartMenuAndPath)
        {
            if (reportProgress != null) reportProgress(97, "正在配置开始菜单与命令行 ade...");
            string startMenuDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), "My Mate ADE");
            InstallerShared.CreateShortcut(Path.Combine(startMenuDir, "My Mate ADE.lnk"), appExe, fullTarget, iconPath, "My Mate ADE 多智能体开发工作台");
            if (File.Exists(uninstExe))
            {
                InstallerShared.CreateShortcut(Path.Combine(startMenuDir, "卸载 My Mate ADE.lnk"), uninstExe, fullTarget, iconPath, "卸载 My Mate ADE");
            }
            InstallerShared.UpdateUserPath(fullTarget, true);
        }

        if (opts.WriteRegistry)
        {
            if (reportProgress != null) reportProgress(99, "正在注册系统应用与卸载信息...");
            using (RegistryKey key = Registry.CurrentUser.CreateSubKey(InstallerShared.UninstallRegKey))
            {
                if (key != null)
                {
                    key.SetValue("DisplayName", "My Mate ADE", RegistryValueKind.String);
                    key.SetValue("DisplayVersion", BuildMeta.AppVersion, RegistryValueKind.String);
                    key.SetValue("Publisher", "shaw1993", RegistryValueKind.String);
                    key.SetValue("InstallLocation", fullTarget, RegistryValueKind.String);
                    key.SetValue("DisplayIcon", File.Exists(iconPath) ? iconPath : appExe, RegistryValueKind.String);
                    key.SetValue("UninstallString", "\"" + uninstExe + "\"", RegistryValueKind.String);
                    key.SetValue("QuietUninstallString", "\"" + uninstExe + "\" /S", RegistryValueKind.String);
                    key.SetValue("NoModify", 1, RegistryValueKind.DWord);
                    key.SetValue("NoRepair", 1, RegistryValueKind.DWord);
                    key.SetValue("EstimatedSize", (int)Math.Max(1024L, totalBytes / 1024L), RegistryValueKind.DWord);
                }
            }
        }

        if (reportProgress != null) reportProgress(100, "安装完成！");

        if (opts.LaunchAfterInstall && File.Exists(appExe))
        {
            ProcessStartInfo psi = new ProcessStartInfo(appExe);
            psi.WorkingDirectory = fullTarget;
            psi.UseShellExecute = true;
            Process.Start(psi);
        }
    }
}

internal sealed class SetupForm : Form
{
    private readonly SetupOptions _opts;
    private readonly TextBox _dirBox;
    private readonly Button _browseBtn;
    private readonly CheckBox _chkDesktop;
    private readonly CheckBox _chkStartPath;
    private readonly CheckBox _chkLaunch;
    private readonly ProgressBar _progress;
    private readonly Label _statusLabel;
    private readonly Button _installBtn;
    private readonly Button _cancelBtn;
    private bool _busy;
    private bool _finished;

    public SetupForm(SetupOptions opts)
    {
        _opts = opts;
        string badge = BuildMeta.IsPersonal ? " [个人专属版]" : "";
        Text = "安装 My Mate ADE v" + BuildMeta.AppVersion + badge;
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        StartPosition = FormStartPosition.CenterScreen;
        BackColor = Color.White;
        Font = new Font("Microsoft YaHei UI", 9.5F, FontStyle.Regular);
        ClientSize = new Size(520, 345);

        try
        {
            Icon selfIcon = Icon.ExtractAssociatedIcon(Assembly.GetExecutingAssembly().Location);
            if (selfIcon != null) Icon = selfIcon;
        }
        catch { }

        Label title = new Label();
        title.Text = "My Mate ADE v" + BuildMeta.AppVersion + badge;
        title.Font = new Font("Microsoft YaHei UI", 14F, FontStyle.Bold);
        title.ForeColor = Color.FromArgb(24, 27, 36);
        title.Location = new Point(24, 18);
        title.AutoSize = true;
        Controls.Add(title);

        Label sub = new Label();
        sub.Text = BuildMeta.IsPersonal
            ? "已内置您的个人中继配置 · 覆盖升级不会影响现有会话、隧道与手机配对"
            : "多智能体编排与跨端协同工作台 · 无需管理员权限，覆盖升级保留全部用户数据";
        sub.ForeColor = Color.FromArgb(95, 102, 118);
        sub.Location = new Point(26, 52);
        sub.Size = new Size(472, 24);
        Controls.Add(sub);

        Label dirTitle = new Label();
        dirTitle.Text = "安装位置：";
        dirTitle.Location = new Point(26, 86);
        dirTitle.AutoSize = true;
        Controls.Add(dirTitle);

        _dirBox = new TextBox();
        _dirBox.Text = opts.TargetDir;
        _dirBox.Location = new Point(26, 110);
        _dirBox.Size = new Size(382, 26);
        Controls.Add(_dirBox);

        _browseBtn = new Button();
        _browseBtn.Text = "浏览...";
        _browseBtn.Location = new Point(416, 108);
        _browseBtn.Size = new Size(78, 28);
        _browseBtn.Click += OnBrowse;
        Controls.Add(_browseBtn);

        _chkDesktop = new CheckBox();
        _chkDesktop.Text = "创建桌面快捷方式";
        _chkDesktop.Checked = opts.CreateDesktopShortcut;
        _chkDesktop.Location = new Point(28, 150);
        _chkDesktop.AutoSize = true;
        Controls.Add(_chkDesktop);

        _chkStartPath = new CheckBox();
        _chkStartPath.Text = "创建开始菜单快捷方式并将 ade 加入命令行 PATH";
        _chkStartPath.Checked = opts.CreateStartMenuAndPath;
        _chkStartPath.Location = new Point(28, 178);
        _chkStartPath.AutoSize = true;
        Controls.Add(_chkStartPath);

        _chkLaunch = new CheckBox();
        _chkLaunch.Text = "安装完成后立即启动 My Mate ADE";
        _chkLaunch.Checked = opts.LaunchAfterInstall;
        _chkLaunch.Location = new Point(28, 206);
        _chkLaunch.AutoSize = true;
        Controls.Add(_chkLaunch);

        _statusLabel = new Label();
        _statusLabel.Text = "准备就绪";
        _statusLabel.ForeColor = Color.FromArgb(80, 86, 100);
        _statusLabel.Location = new Point(26, 242);
        _statusLabel.Size = new Size(468, 20);
        _statusLabel.AutoEllipsis = true;
        Controls.Add(_statusLabel);

        _progress = new ProgressBar();
        _progress.Location = new Point(26, 265);
        _progress.Size = new Size(468, 18);
        _progress.Minimum = 0;
        _progress.Maximum = 100;
        Controls.Add(_progress);

        _installBtn = new Button();
        _installBtn.Text = "立即安装";
        _installBtn.Location = new Point(300, 298);
        _installBtn.Size = new Size(96, 32);
        _installBtn.BackColor = Color.FromArgb(37, 99, 235);
        _installBtn.ForeColor = Color.White;
        _installBtn.FlatStyle = FlatStyle.Flat;
        _installBtn.FlatAppearance.BorderSize = 0;
        _installBtn.Click += OnInstallClick;
        Controls.Add(_installBtn);

        _cancelBtn = new Button();
        _cancelBtn.Text = "取消";
        _cancelBtn.Location = new Point(406, 298);
        _cancelBtn.Size = new Size(88, 32);
        _cancelBtn.Click += delegate { if (!_busy) Close(); };
        Controls.Add(_cancelBtn);

        AcceptButton = _installBtn;
        FormClosing += delegate(object s, FormClosingEventArgs e)
        {
            if (_busy) e.Cancel = true;
        };
    }

    private void OnBrowse(object sender, EventArgs e)
    {
        using (FolderBrowserDialog dlg = new FolderBrowserDialog())
        {
            dlg.Description = "选择 My Mate ADE 安装目录";
            dlg.SelectedPath = _dirBox.Text;
            if (dlg.ShowDialog(this) == DialogResult.OK && !string.IsNullOrWhiteSpace(dlg.SelectedPath))
            {
                string chosen = dlg.SelectedPath.Trim();
                if (!chosen.EndsWith("My Mate ADE", StringComparison.OrdinalIgnoreCase))
                {
                    chosen = Path.Combine(chosen, "My Mate ADE");
                }
                _dirBox.Text = chosen;
            }
        }
    }

    private void OnInstallClick(object sender, EventArgs e)
    {
        if (_finished)
        {
            Close();
            return;
        }
        string targetDir = (_dirBox.Text ?? "").Trim();
        if (string.IsNullOrEmpty(targetDir))
        {
            MessageBox.Show(this, "请选择有效的安装目录。", "My Mate ADE", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return;
        }
        if (!InstallerShared.RequireIdle(targetDir, false, this))
        {
            return;
        }

        _opts.TargetDir = targetDir;
        _opts.CreateDesktopShortcut = _chkDesktop.Checked;
        _opts.CreateStartMenuAndPath = _chkStartPath.Checked;
        _opts.LaunchAfterInstall = _chkLaunch.Checked;

        _busy = true;
        _dirBox.Enabled = false;
        _browseBtn.Enabled = false;
        _chkDesktop.Enabled = false;
        _chkStartPath.Enabled = false;
        _chkLaunch.Enabled = false;
        _installBtn.Enabled = false;
        _cancelBtn.Enabled = false;

        Thread worker = new Thread(delegate()
        {
            try
            {
                SetupEngine.RunInstall(_opts, delegate(int pct, string msg)
                {
                    BeginInvoke((MethodInvoker)delegate
                    {
                        _progress.Value = Math.Max(0, Math.Min(100, pct));
                        _statusLabel.Text = msg;
                    });
                });
                BeginInvoke((MethodInvoker)delegate
                {
                    _busy = false;
                    _finished = true;
                    _progress.Value = 100;
                    _statusLabel.Text = "安装成功：" + _opts.TargetDir;
                    if (_opts.LaunchAfterInstall)
                    {
                        Close();
                    }
                    else
                    {
                        _installBtn.Text = "完成";
                        _installBtn.Enabled = true;
                    }
                });
            }
            catch (Exception ex)
            {
                BeginInvoke((MethodInvoker)delegate
                {
                    _busy = false;
                    _dirBox.Enabled = true;
                    _browseBtn.Enabled = true;
                    _chkDesktop.Enabled = true;
                    _chkStartPath.Enabled = true;
                    _chkLaunch.Enabled = true;
                    _installBtn.Enabled = true;
                    _cancelBtn.Enabled = true;
                    _statusLabel.Text = "安装失败";
                    MessageBox.Show(this, "安装过程中出错：\n" + ex.Message, "My Mate ADE 安装向导", MessageBoxButtons.OK, MessageBoxIcon.Error);
                });
            }
        });
        worker.IsBackground = true;
        worker.Start();
    }
}

internal static class SetupProgram
{
    [STAThread]
    private static int Main(string[] args)
    {
        NativeMethods.SetProcessDPIAware();
        SetupOptions opts = SetupOptions.Parse(args);
        if (opts.Silent)
        {
            try
            {
                if (!InstallerShared.RequireIdle(opts.TargetDir, true, null)) return 2;
                SetupEngine.RunInstall(opts, null);
                return 0;
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("Setup failed: " + ex.Message);
                return 1;
            }
        }
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Application.Run(new SetupForm(opts));
        return 0;
    }
}
#endif
