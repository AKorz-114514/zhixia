// Zhixia Windows launcher.
//
// The delivered app contains two executables:
//   zhixia.exe     - this launcher (GUI, small, no runtime dependencies beyond .NET Framework 4)
//   zhixia-app.exe - the real Electron application (renamed by scripts/after-pack.cjs)
//
// Double-clicking zhixia.exe (or the legacy name 启动知匣.exe) starts the real app with a
// clean environment, first with the normal Chromium sandbox and then, only if startup fails,
// with --no-sandbox --disable-gpu. The app's single-instance lock is respected: if it is
// already running, its window is brought to the foreground instead of starting it twice.
//
// Compile with Windows' built-in .NET Framework csc (C# 5): see scripts/build-launcher.ps1.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

[assembly: AssemblyTitle("知匣启动器")]
[assembly: AssemblyDescription("知匣 Windows 启动器")]
[assembly: AssemblyProduct("知匣")]
[assembly: AssemblyCompany("Zhixia")]
[assembly: AssemblyVersion("1.0.0.0")]
[assembly: AssemblyFileVersion("1.0.0.0")]

namespace ZhixiaLauncher
{
    internal static class Program
    {
        // Name produced by scripts/after-pack.cjs. The launcher also falls back to a plain
        // zhixia.exe when it is not itself called zhixia.exe (compatibility with older layouts).
        private const string RenamedAppExe = "zhixia-app.exe";

        private const int StartupTimeoutMs = 15000;
        private const int PollIntervalMs = 200;
        private const int ExistingWindowWaitMs = 3000;

        private const uint MB_OK = 0x00000000;
        private const uint MB_ICONERROR = 0x00000010;
        private const uint MB_SETFOREGROUND = 0x00010000;
        private const int SW_SHOW = 5;
        private const int SW_RESTORE = 9;

        private static string _installDir = String.Empty;
        private static string _homeWithSlash = String.Empty;
        private static string _logPath = String.Empty;

        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern int MessageBoxW(IntPtr hWnd, string text, string caption, uint type);

        [DllImport("user32.dll")]
        private static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll")]
        private static extern bool IsIconic(IntPtr hWnd);

        [STAThread]
        private static int Main(string[] args)
        {
            string selfPath;
            try
            {
                selfPath = Assembly.GetExecutingAssembly().Location;
                if (String.IsNullOrEmpty(selfPath))
                    selfPath = Process.GetCurrentProcess().MainModule.FileName;
                _installDir = Path.GetDirectoryName(selfPath);
                if (String.IsNullOrEmpty(_installDir))
                    throw new InvalidOperationException("无法确定启动器所在目录");
            }
            catch (Exception ex)
            {
                ShowError("知匣启动器无法确定自身位置：\r\n\r\n" + ex.Message);
                return 1;
            }

            _homeWithSlash = _installDir.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar)
                + Path.DirectorySeparatorChar;

            // The launcher is reliable regardless of the working directory it is started from.
            try { Environment.CurrentDirectory = _installDir; } catch { }

            // Chromium/Electron reads ZHIXIA_HOME for portable paths; make sure it points at us.
            SetEnv("ZHIXIA_HOME", _homeWithSlash);

            // Critical: Electron hosts (editors, terminals, this app's own tooling) can leak
            // ELECTRON_RUN_AS_NODE=1 to every child process. In that mode Electron runs as
            // plain Node and zhixia.exe exits silently with code 0 and no window.
            string inheritedRunAsNode = GetEnv("ELECTRON_RUN_AS_NODE");
            SetEnv("ELECTRON_RUN_AS_NODE", null);

            try
            {
                Directory.CreateDirectory(Path.Combine(_installDir, "data"));
                _logPath = Path.Combine(_installDir, "data", "zhixia-launcher.log");
            }
            catch
            {
                // Logging must never prevent the app from starting.
            }

            // After clearing, the process value is null; record what was inherited for support.
            Log("launcher start dir=" + _installDir + " inherited ELECTRON_RUN_AS_NODE=" +
                (inheritedRunAsNode ?? "<unset>") + " args=" + JoinArgs(args));

            // Keep the old launcher's helpful Mark-of-the-Web cleanup. This is not a signature
            // check and does not bypass SmartScreen; it only prevents repeat "Open File" prompts
            // for files extracted from a downloaded zip.
            RemoveZoneIdentifiers();

            string appExe = FindAppExe(selfPath);
            List<string> missing = FindMissingFiles(appExe);
            if (missing.Count > 0)
            {
                string detail = String.Join("\r\n", missing.ToArray());
                Log("incomplete install: missing " + String.Join(", ", missing.ToArray()));
                ShowError("知匣安装不完整，无法启动。\r\n\r\n目录：" + _installDir +
                    "\r\n缺少：\r\n" + detail +
                    "\r\n\r\n请把压缩包完整解压到一个普通可写文件夹后，再双击 zhixia.exe。\r\n" +
                    "不要在压缩软件窗口里直接运行，也不要只复制 exe。\r\n" +
                    "如果刚刚解压，请确认杀毒软件没有隔离或删除文件。");
                return 1;
            }

            // Never start a second instance. The app has a single-instance lock; bring the
            // existing window forward instead of relying on a second process hand-off.
            if (FindRunningApp(appExe) != null)
            {
                IntPtr hwnd = WaitForExistingWindow(appExe, ExistingWindowWaitMs);
                if (hwnd != IntPtr.Zero)
                {
                    ShowWindowAsync(hwnd, IsIconic(hwnd) ? SW_RESTORE : SW_SHOW);
                    SetForegroundWindow(hwnd);
                }
                Log("already running; window=" + (hwnd != IntPtr.Zero ? "focused" : "not found yet"));
                return 0;
            }

            string userArgs = JoinArgs(args);

            Process first = null;
            try
            {
                first = StartApp(appExe, userArgs, "sandbox");
                bool firstOk;
                string firstDetail;
#if LAUNCHER_TEST_FORCE_FALLBACK
                Thread.Sleep(1500);
                KillProcessTree(first);
                firstOk = false;
                firstDetail = "test define LAUNCHER_TEST_FORCE_FALLBACK";
#else
                firstOk = WaitForStartup(first, appExe, "sandbox", out firstDetail);
#endif
                if (firstOk)
                {
                    Log("sandbox startup OK (" + firstDetail + ")");
                    return 0;
                }
                Log("sandbox startup failed: " + firstDetail);
            }
            catch (Exception ex)
            {
                Log("sandbox launch error: " + ex.Message);
            }

            if (first != null)
                KillProcessTree(first);

            string compatArgs = AddMissingFlags(userArgs, args);
            Process second = null;
            try
            {
                second = StartApp(appExe, compatArgs, "compat");
                string secondDetail;
                bool secondOk = WaitForStartup(second, appExe, "compat", out secondDetail);
                if (secondOk)
                {
                    Log("compatibility startup OK (" + secondDetail + ")");
                    return 0;
                }
                Log("compatibility startup failed: " + secondDetail);
                KillProcessTree(second);
                ShowError("知匣启动失败。\r\n\r\n已尝试正常沙箱模式和兼容模式（--no-sandbox --disable-gpu）。\r\n" +
                    "兼容模式说明：" + secondDetail + "\r\n\r\n" +
                    "请查看以下日志：\r\n  " + _logPath + "\r\n  " +
                    Path.Combine(_installDir, "data", "zhixia-main.log") +
                    "\r\n\r\n可能原因：安装不完整、被杀毒软件或系统策略拦截、安装目录不可写，\r\n" +
                    "或文件被其他程序占用。请先完整解压到普通可写文件夹后再试。");
            }
            catch (Exception ex)
            {
                Log("compat launch error: " + ex.Message);
                if (second != null)
                    KillProcessTree(second);
                ShowError("知匣启动失败。\r\n\r\n正常沙箱模式和兼容模式都无法启动：\r\n\r\n" + ex.Message +
                    "\r\n\r\n请确认压缩包已完整解压到普通可写文件夹，并查看：\r\n  " + _logPath);
            }
            return 1;
        }

        private static string FindAppExe(string selfPath)
        {
            string[] candidates = new string[] { RenamedAppExe, "zhixia.exe" };
            string selfFull = null;
            try { selfFull = Path.GetFullPath(selfPath); } catch { }

            foreach (string name in candidates)
            {
                string candidate = Path.Combine(_installDir, name);
                string candidateFull;
                try { candidateFull = Path.GetFullPath(candidate); } catch { continue; }

                // Never treat this launcher as the application, even if it is named zhixia.exe.
                if (selfFull != null &&
                    String.Equals(candidateFull, selfFull, StringComparison.OrdinalIgnoreCase))
                    continue;

                if (File.Exists(candidate))
                    return candidate;
            }
            return null;
        }

        private static List<string> FindMissingFiles(string appExe)
        {
            List<string> missing = new List<string>();
            if (appExe == null)
                missing.Add(RenamedAppExe + "（或旧布局的 zhixia.exe）");
            else if (!File.Exists(appExe))
                missing.Add(Path.GetFileName(appExe));
            if (!File.Exists(Path.Combine(_installDir, "resources", "app.asar")))
                missing.Add(@"resources\app.asar");
            return missing;
        }

        private static Process FindRunningApp(string appExe)
        {
            Process[] list;
            try { list = Process.GetProcessesByName(Path.GetFileNameWithoutExtension(appExe)); }
            catch { return null; }

            Process match = null;
            foreach (Process p in list)
            {
                if (match != null) { p.Dispose(); continue; }
                try
                {
                    if (String.Equals(p.MainModule.FileName, appExe, StringComparison.OrdinalIgnoreCase))
                        match = p;
                    else
                        p.Dispose();
                }
                catch
                {
                    p.Dispose();
                }
            }
            return match;
        }

        private static IntPtr WaitForExistingWindow(string appExe, int waitMs)
        {
            int waited = 0;
            while (true)
            {
                IntPtr found = FindWindowHandle(appExe);
                if (found != IntPtr.Zero)
                    return found;
                if (waited >= waitMs)
                    return IntPtr.Zero;
                Thread.Sleep(PollIntervalMs);
                waited += PollIntervalMs;
            }
        }

        private static IntPtr FindWindowHandle(string appExe)
        {
            Process[] list;
            try { list = Process.GetProcessesByName(Path.GetFileNameWithoutExtension(appExe)); }
            catch { return IntPtr.Zero; }

            IntPtr hwnd = IntPtr.Zero;
            foreach (Process p in list)
            {
                try
                {
                    if (String.Equals(p.MainModule.FileName, appExe, StringComparison.OrdinalIgnoreCase))
                    {
                        IntPtr handle = p.MainWindowHandle;
                        if (handle != IntPtr.Zero)
                            hwnd = handle;
                    }
                }
                catch
                {
                    // Access denied or the process exited; ignore.
                }
                finally
                {
                    p.Dispose();
                }
            }
            return hwnd;
        }

        private static Process StartApp(string appExe, string args, string mode)
        {
            ProcessStartInfo info = new ProcessStartInfo();
            info.FileName = appExe;
            info.Arguments = args;
            info.WorkingDirectory = _installDir;
            info.UseShellExecute = false;
            // Do not let a stale parent value reach Electron. Set it explicitly on the child.
            info.EnvironmentVariables.Remove("ELECTRON_RUN_AS_NODE");
            info.EnvironmentVariables["ZHIXIA_HOME"] = _homeWithSlash;
            Process process = Process.Start(info);
            if (process == null)
                throw new InvalidOperationException("进程未能创建");
            Log(mode + " start pid=" + process.Id + " cmd=" + appExe + " " + args);
            return process;
        }

        private static bool WaitForStartup(Process process, string appExe, string mode, out string detail)
        {
            Stopwatch watch = Stopwatch.StartNew();
            while (true)
            {
                bool exited;
                try { process.Refresh(); exited = process.HasExited; }
                catch (Exception ex)
                {
                    detail = "无法查询进程状态：" + ex.Message;
                    return false;
                }

                if (exited)
                {
                    int exitCode = -1;
                    try { exitCode = process.ExitCode; } catch { }
                    // A code-0 exit usually means the single-instance lock was taken by a
                    // concurrent start. That is success, not a reason to launch again.
                    if (exitCode == 0)
                    {
                        Process other = FindRunningApp(appExe);
                        if (other != null)
                        {
                            other.Dispose();
                            detail = "another instance is already running";
                            return true;
                        }
                    }
                    detail = "进程已退出，退出码 " + exitCode + "，耗时 " +
                        watch.ElapsedMilliseconds + " ms";
                    return false;
                }

                if (process.MainWindowHandle != IntPtr.Zero)
                {
                    detail = "窗口已出现，耗时 " + watch.ElapsedMilliseconds + " ms";
                    return true;
                }

                if (watch.ElapsedMilliseconds >= StartupTimeoutMs)
                {
                    detail = "等待 " + StartupTimeoutMs + " ms 后仍未出现窗口";
                    return false;
                }
                Thread.Sleep(PollIntervalMs);
            }
        }

        private static void KillProcessTree(Process process)
        {
            if (process == null)
                return;
            try
            {
                if (process.HasExited)
                    return;
            }
            catch
            {
                return;
            }

            try
            {
                ProcessStartInfo info = new ProcessStartInfo("taskkill.exe",
                    "/PID " + process.Id + " /T /F");
                info.UseShellExecute = false;
                info.CreateNoWindow = true;
                info.WindowStyle = ProcessWindowStyle.Hidden;
                Process killer = Process.Start(info);
                if (killer != null)
                {
                    killer.WaitForExit(5000);
                    killer.Dispose();
                }
            }
            catch
            {
                // Fall through to Process.Kill.
            }

            try
            {
                if (!process.HasExited)
                {
                    process.Kill();
                    process.WaitForExit(3000);
                }
            }
            catch
            {
                // Best effort only; this is our own just-started process.
            }
        }

        private static string AddMissingFlags(string userArgs, string[] args)
        {
            bool hasNoSandbox = false;
            bool hasDisableGpu = false;
            foreach (string a in args)
            {
                if (String.Equals(a, "--no-sandbox", StringComparison.OrdinalIgnoreCase)) hasNoSandbox = true;
                if (String.Equals(a, "--disable-gpu", StringComparison.OrdinalIgnoreCase)) hasDisableGpu = true;
            }
            string result = userArgs ?? String.Empty;
            if (!hasNoSandbox)
                result = result.Length == 0 ? "--no-sandbox" : result + " --no-sandbox";
            if (!hasDisableGpu)
                result = result.Length == 0 ? "--disable-gpu" : result + " --disable-gpu";
            return result;
        }

        private static string JoinArgs(string[] args)
        {
            if (args == null || args.Length == 0)
                return String.Empty;
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < args.Length; i++)
            {
                if (i > 0) sb.Append(' ');
                sb.Append(QuoteArgument(args[i]));
            }
            return sb.ToString();
        }

        // Standard Windows command-line quoting (same algorithm as the .NET runtime).
        private static string QuoteArgument(string arg)
        {
            if (arg == null)
                return "\"\"";
            if (arg.Length == 0)
                return "\"\"";
            if (arg.IndexOfAny(new char[] { ' ', '\t', '"' }) < 0)
                return arg;

            StringBuilder sb = new StringBuilder();
            sb.Append('"');
            int backslashes = 0;
            foreach (char c in arg)
            {
                if (c == '\\')
                {
                    backslashes++;
                    continue;
                }
                if (c == '"')
                {
                    sb.Append('\\', backslashes * 2 + 1);
                    sb.Append('"');
                    backslashes = 0;
                    continue;
                }
                if (backslashes > 0)
                {
                    sb.Append('\\', backslashes);
                    backslashes = 0;
                }
                sb.Append(c);
            }
            if (backslashes > 0)
                sb.Append('\\', backslashes * 2);
            sb.Append('"');
            return sb.ToString();
        }

        private static void RemoveZoneIdentifiers()
        {
            try
            {
                foreach (string file in Directory.EnumerateFiles(_installDir, "*", SearchOption.AllDirectories))
                {
                    try
                    {
                        if (File.Exists(file + ":Zone.Identifier"))
                            File.Delete(file + ":Zone.Identifier");
                    }
                    catch
                    {
                        // Locked, read-only or unsupported file system; not fatal.
                    }
                }
            }
            catch
            {
                // Best effort only.
            }
        }

        private static void SetEnv(string name, string value)
        {
            try
            {
                Environment.SetEnvironmentVariable(name, value, EnvironmentVariableTarget.Process);
            }
            catch
            {
                // Best effort; the child environment is also set explicitly in StartApp.
            }
        }

        private static string GetEnv(string name)
        {
            try { return Environment.GetEnvironmentVariable(name); }
            catch { return null; }
        }

        private static void Log(string message)
        {
            if (String.IsNullOrEmpty(_logPath))
                return;
            try
            {
                string line = "[" + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff") + "] " + message +
                    Environment.NewLine;
                File.AppendAllText(_logPath, line, new UTF8Encoding(false));
            }
            catch
            {
                // Logging must never prevent startup.
            }
        }

        private static void ShowError(string message)
        {
            Log("ERROR: " + message.Replace("\r", " ").Replace("\n", " "));
            try
            {
                MessageBoxW(IntPtr.Zero, message, "知匣", MB_OK | MB_ICONERROR | MB_SETFOREGROUND);
            }
            catch
            {
                // No interactive desktop (for example a service session); the log and the
                // non-zero exit code carry the error instead.
            }
        }
    }
}
