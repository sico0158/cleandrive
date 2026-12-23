// Double-click launcher for the drive clean tool ("드라이브 정리.exe" next to the drive-clean folder).
// A GUI-subsystem exe, so no console window appears and no file association is needed
// (a .wsf can open the "choose an app" box on PCs without a script association).
// Starts `node drive-clean/server.mjs` hidden from the exe's own folder and exits at once;
// the server opens the Edge app window and quits when that window closes.
// `--keep "<folder>"` (the Explorer folder menu): runs `node drive-clean/keep-cli.mjs add "<folder>"` hidden,
// waits for it and shows what it printed. The tool window is not needed for this.
// An update that was cut off (power, crash) is undone first, from the copy in .update-prev and without Node.js,
// because node.exe itself may be one of the half-written files (class Undo; drive-clean/swap.mjs does the same for .wsf).
// Node.js: runtime/node.exe next to this exe when it is there (releases have it). Without it Node.js 24 or newer is looked
// up on PATH (this process, then the machine and user PATH in the registry). When there is none, a Yes/No box asks to install it, with a small progress window while it runs:
// winget (package OpenJS.NodeJS.LTS) when winget exists, otherwise the official Windows x64 msi from nodejs.org
// (newest LTS from /dist/index.json, SHA-256 checked against SHASUMS256.txt, the signer checked to be OpenJS Foundation,
// the file held open read-only until msiexec ends, run with msiexec). After the install
// the registry PATH is read again and the start goes on at once. Nothing is bundled into the exe.
// Test switches (read only when DRIVE_CLEAN_SETUP_TEST=1; windows are replaced by lines on standard output):
//   DRIVE_CLEAN_SETUP_ANSWER=yes|no   answer of the install question (default no)
//   DRIVE_CLEAN_SETUP_REGPATH=<paths> used in place of the registry PATH
//   DRIVE_CLEAN_SETUP_BASE=<url>      used in place of https://nodejs.org/dist
//   DRIVE_CLEAN_SETUP_MSIEXEC=<exe>   used in place of msiexec.exe (and run without the admin prompt)
//   DRIVE_CLEAN_SETUP_NOSIG=1         skip the signature check of the downloaded msi (fake msi files are not signed)
//   DRIVE_CLEAN_SETUP_THROW=1         the install throws at once (to see the "설치 실패 (<exception>)" text)
// Build (.NET Framework csc that ships with Windows): node drive-clean/launcher/build.mjs
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

static class DriveCleanLauncher
{
    const string Title = "드라이브 정리";
    const int MinMajor = 24;
    const string DistBase = "https://nodejs.org/dist";
    const string WingetId = "OpenJS.NodeJS.LTS";
    const string NodeSite = "https://nodejs.org";

    static bool test;
    static TextWriter outw = TextWriter.Null;

    [STAThread]
    static int Main(string[] args)
    {
        test = Environment.GetEnvironmentVariable("DRIVE_CLEAN_SETUP_TEST") == "1";
        if (test)
        {
            try { outw = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true }; }
            catch (Exception) { outw = TextWriter.Null; }
        }
        else
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
        }
        try { ServicePointManager.SecurityProtocol |= (SecurityProtocolType)3072; } catch (Exception) { }   // add TLS 1.2

        string dir = AppDomain.CurrentDomain.BaseDirectory;
        string tool = Path.Combine(dir, "drive-clean");
        int undo = Undo.Run(dir);
        if (undo != 0) return undo;
        if (args.Length == 2 && args[0] == "--keep") return Keep(tool, args[1]);

        string server = Path.Combine(tool, "server.mjs");
        if (!File.Exists(server))
        {
            Show("server.mjs 없음\n" + server, MessageBoxIcon.Warning);
            return 1;
        }
        string node;
        int fail = EnsureNode(dir, out node);
        if (fail != 0) return fail;
        var psi = NodeStart(node, Quote(server), tool);
        // tells the server which exe to put in the Explorer menu (lib/shellmenu.mjs)
        psi.EnvironmentVariables["DRIVE_CLEAN_LAUNCHER"] = Application.ExecutablePath;
        try
        {
            Process.Start(psi);
        }
        catch (Exception)
        {
            Show("Node.js 없음", MessageBoxIcon.Warning);
            return 2;
        }
        return 0;
    }

    static int Keep(string tool, string folder)
    {
        string cli = Path.Combine(tool, "keep-cli.mjs");
        if (!File.Exists(cli))
        {
            Show("keep-cli.mjs 없음\n" + cli, MessageBoxIcon.Warning);
            return 1;
        }
        string node;
        int fail = EnsureNode(Path.GetDirectoryName(tool), out node);
        if (fail != 0) return fail;
        var psi = NodeStart(node, Quote(cli) + " add " + Quote(folder), tool);
        psi.RedirectStandardOutput = true;
        psi.StandardOutputEncoding = new UTF8Encoding(false);
        string text;
        int code;
        try
        {
            using (var p = Process.Start(psi))
            {
                var read = p.StandardOutput.ReadToEndAsync();
                if (!p.WaitForExit(30000)) { try { p.Kill(); } catch (Exception) { } text = "제외 목록 추가 실패: 시간 초과\n" + folder; code = 5; }
                else { p.WaitForExit(); text = read.Result.Trim(); code = p.ExitCode; }
            }
        }
        catch (Exception)
        {
            Show("Node.js 없음", MessageBoxIcon.Warning);
            return 2;
        }
        if (text.Length == 0) text = "제외 목록 추가 실패\n" + folder;
        Show(text, code == 0 ? MessageBoxIcon.Information : MessageBoxIcon.Warning);
        return code;
    }

    // ---- Node.js: find it, or ask and install it ----

    // 0 = a usable node.exe (the one in runtime/, or 24 or newer) is in `node`; otherwise the exit code to leave with
    // (3 = install declined, 4 = install failed or cancelled)
    static int EnsureNode(string dir, out string node)
    {
        node = Path.Combine(dir, @"runtime\node.exe");
        if (File.Exists(node)) { Out("[node] " + node); return 0; }
        string seen;
        node = FindNode(out seen);
        if (node != null) return 0;

        string now = seen == null ? "없음" : seen;
        if (!Ask("Node.js " + MinMajor + " 이상이 필요합니다.\n현재: " + now + "\n\n설치할까요?"))
        {
            Show("Node.js 설치 안 함\n" + NodeSite + " 에서 설치한 뒤 다시 실행하세요.", MessageBoxIcon.Information);
            return 3;
        }
        string error = RunInstall();
        node = FindNode(out seen);
        if (node != null) return 0;
        if (error == null) error = "설치 후 Node.js " + MinMajor + " 이상을 찾지 못함";
        Show("Node.js 설치 실패\n" + error + "\n" + NodeSite + " 에서 직접 설치할 수 있습니다.", MessageBoxIcon.Warning);
        return 4;
    }

    // The first node.exe on PATH whose version is MinMajor or newer. `seen` is the version of the first node found
    // (null when there is none), for the question text.
    static string FindNode(out string seen)
    {
        seen = null;
        foreach (string file in FindAll("node.exe"))
        {
            string v = NodeVersion(file);
            if (v == null) continue;
            if (seen == null) seen = v;
            if (MajorOf(v) >= MinMajor) { Out("[node] " + file + " " + v); return file; }
        }
        return null;
    }

    static string NodeVersion(string file)
    {
        var r = Run(file, "-v", 10000);
        if (!r.Started || r.TimedOut || r.Code != 0) return null;
        var m = Regex.Match(r.Output, @"^\s*v?(\d+\.\d+\.\d+)");
        return m.Success ? m.Groups[1].Value : null;
    }

    static int MajorOf(string v)
    {
        int n;
        return int.TryParse(v.Split('.')[0], out n) ? n : 0;
    }

    // Directories a program can start from: this process's PATH, then the machine and user PATH in the registry
    // (an install that just finished shows up there before any running process sees it).
    static List<string> PathDirs()
    {
        var dirs = new List<string>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (string src in new string[] { Environment.GetEnvironmentVariable("PATH"), RegistryPath() })
        {
            foreach (string part in (src ?? "").Split(';'))
            {
                string d = part.Trim().Trim('"');
                if (d.Length == 0) continue;
                if (seen.Add(d.TrimEnd('\\', '/'))) dirs.Add(d);
            }
        }
        return dirs;
    }

    static string RegistryPath()
    {
        string over = Test("DRIVE_CLEAN_SETUP_REGPATH");
        if (over != null) return over;
        return ReadPath(Registry.LocalMachine, @"SYSTEM\CurrentControlSet\Control\Session Manager\Environment") + ";" + ReadPath(Registry.CurrentUser, "Environment");
    }

    static string ReadPath(RegistryKey root, string sub)
    {
        try
        {
            using (var k = root.OpenSubKey(sub))
            {
                // GetValue expands %SystemRoot% style parts of a REG_EXPAND_SZ value
                var v = k == null ? null : k.GetValue("Path") as string;
                return v ?? "";
            }
        }
        catch (Exception) { return ""; }
    }

    static List<string> FindAll(string exe)
    {
        var found = new List<string>();
        foreach (string d in PathDirs())
        {
            try
            {
                string f = Path.Combine(d, exe);
                if (File.Exists(f)) found.Add(f);
            }
            catch (Exception) { }
        }
        return found;
    }

    // environment value that only counts in test mode
    static string Test(string name)
    {
        return test ? Environment.GetEnvironmentVariable(name) : null;
    }

    static ProcessStartInfo NodeStart(string node, string args, string workDir)
    {
        var psi = new ProcessStartInfo(node, args);
        psi.UseShellExecute = false;
        psi.CreateNoWindow = true;
        psi.WindowStyle = ProcessWindowStyle.Hidden;
        psi.WorkingDirectory = workDir;
        // the node that was picked comes first, and a PATH the install has just changed is already in it
        var dirs = PathDirs();
        dirs.Insert(0, Path.GetDirectoryName(node));
        psi.EnvironmentVariables["PATH"] = string.Join(";", dirs.ToArray());
        return psi;
    }

    // ---- install ----

    // null when the install ended well, otherwise what to show
    static string RunInstall()
    {
        string error = null;
        Action<Action<string>> work = delegate (Action<string> status)
        {
            try { error = Install(status); }
            catch (Exception e) { error = "설치 실패 (" + e.GetType().Name + ")"; }
        };
        if (test)
        {
            Out("[진행:열림] Node.js 설치 중");
            work(delegate (string s) { Out("[진행] " + s); });
            Out("[진행:닫힘]");
            return error;
        }
        using (var form = new ProgressForm())
        {
            form.Shown += delegate
            {
                var t = new Thread(delegate ()
                {
                    work(form.SetStatus);
                    form.Done();
                });
                t.IsBackground = true;
                t.Start();
            };
            form.ShowDialog();
        }
        return error;
    }

    static string Install(Action<string> status)
    {
        if (Test("DRIVE_CLEAN_SETUP_THROW") == "1") throw new InvalidOperationException("test");
        string winget = FindWinget();
        return winget != null ? InstallWinget(winget, status) : InstallMsi(status);
    }

    static string FindWinget()
    {
        foreach (string f in FindAll("winget.exe"))
        {
            var r = Run(f, "--version", 15000);
            if (r.Started && !r.TimedOut && r.Code == 0) return f;
        }
        return null;
    }

    static string InstallWinget(string winget, Action<string> status)
    {
        status("winget 설치 중");
        var r = Run(winget, "install --id " + WingetId + " --exact --source winget --silent --accept-package-agreements --accept-source-agreements", 15 * 60 * 1000);
        if (!r.Started) return "winget 실행 실패";
        if (r.TimedOut) return "설치 시간 초과";
        if (r.Code == 0) return null;
        if (r.Code == WingetRebootToFinish) return RestartText;   // shown only when no usable node shows up yet
        if (r.Code == WingetCancelledByUser || WingetOutputCancelled(r.Output)) return CancelText;
        if (!Online()) return "인터넷 연결 없음";
        return "설치 실패 (winget 코드 " + Code(r.Code) + ")";
    }

    // winget returnCodes.md: 0x8A15010C APPINSTALLER_CLI_ERROR_INSTALL_CANCELLED_BY_USER, 0x8A150109 ..._REBOOT_REQUIRED_TO_FINISH
    const int WingetCancelledByUser = unchecked((int)0x8A15010C);
    const int WingetRebootToFinish = unchecked((int)0x8A150109);
    const string CancelText = "설치 취소됨 (관리자 확인 거절)";
    const string RestartText = "설치됨, PC를 다시 시작한 뒤 실행하세요";

    // The msi is started by winget itself (the admin window comes from the msi, not from winget), so a refusal ends as
    // 0x8A150049 (MSI install failed) and winget prints the msi's own exit code at the end of a line:
    // "Installer failed with exit code: 1602" (ko-KR: "설치 관리자가 종료 코드로 인해 실패함: 1602").
    // 1602 = cancelled by the user, 1223 = ERROR_CANCELLED, 0x800704C7 / -2147023673 = the same as an HRESULT.
    static bool WingetOutputCancelled(string output)
    {
        return Regex.IsMatch(output, @"(?<![\w.])(1223|1602|0x800704C7|-2147023673)\s*$", RegexOptions.Multiline | RegexOptions.IgnoreCase);
    }

    static string InstallMsi(Action<string> status)
    {
        string bas = Test("DRIVE_CLEAN_SETUP_BASE") ?? DistBase;
        string err;

        status("버전 확인 중");
        string index = HttpText(bas + "/index.json", out err);
        if (index == null) return err;
        string ver = PickLts(index);
        if (ver == null) return "받을 Node.js " + MinMajor + " 이상 LTS 없음";

        string msiName = "node-" + ver + "-x64.msi";
        string sums = HttpText(bas + "/" + ver + "/SHASUMS256.txt", out err);
        if (sums == null) return err;
        var m = Regex.Match(sums, @"^([0-9a-fA-F]{64})[ \t]+\*?" + Regex.Escape(msiName) + @"[ \t]*\r?$", RegexOptions.Multiline);
        if (!m.Success) return "SHA-256 목록에 " + msiName + " 없음";
        string want = m.Groups[1].Value;

        string tmp = Path.Combine(Path.GetTempPath(), "drive-clean-node-" + Guid.NewGuid().ToString("N").Substring(0, 8));
        try
        {
            Directory.CreateDirectory(tmp);
            string msi = Path.Combine(tmp, msiName);
            err = HttpFile(bas + "/" + ver + "/" + msiName, msi, status);
            if (err != null) return err;

            // read-only and shared for reading only: nobody can change or replace the file between the checks and msiexec
            using (var hold = new FileStream(msi, FileMode.Open, FileAccess.Read, FileShare.Read))
                return Verified(hold, msi, want, ver, status);
        }
        finally
        {
            try { Directory.Delete(tmp, true); } catch (Exception) { }
        }
    }

    // the downloaded msi is open in hold: hash, signer, then msiexec
    static string Verified(FileStream hold, string msi, string want, string ver, Action<string> status)
    {
        status("SHA-256 확인 중");
        string got = Sha256(hold);
        if (!string.Equals(got, want, StringComparison.OrdinalIgnoreCase)) return "SHA-256 불일치";

        if (Test("DRIVE_CLEAN_SETUP_NOSIG") != "1")
        {
            status("서명 확인 중");
            string bad = CheckSignature(msi);
            if (bad != null) return bad;
        }

        status("Node.js " + ver.TrimStart('v') + " 설치 중");
        string msiexec = Test("DRIVE_CLEAN_SETUP_MSIEXEC") ?? Path.Combine(Environment.SystemDirectory, "msiexec.exe");
        var psi = new ProcessStartInfo(msiexec, "/i " + Quote(msi) + " /qn /norestart");
        psi.UseShellExecute = true;
        psi.WindowStyle = ProcessWindowStyle.Hidden;
        if (!test) psi.Verb = "runas";   // the admin confirmation window
        try
        {
            using (var p = Process.Start(psi))
            {
                if (!p.WaitForExit(15 * 60 * 1000)) { try { p.Kill(); } catch (Exception) { } return "설치 시간 초과"; }
                int code = p.ExitCode;
                if (code == 0) return null;
        if (code == 3010 || code == 1641) return RestartText;   // done, restart wanted
                return MsiFailure(code);
            }
        }
        catch (Win32Exception e)
        {
            return MsiFailure(e.NativeErrorCode);
        }
    }

    static string MsiFailure(int code)
    {
        if (code == 1223 || code == 1602 || code == -2147023673) return CancelText;   // 1223 refused the admin window, 1602 cancelled
        return "설치 실패 (코드 " + code + ")";
    }

    // newest LTS (MinMajor or newer) that has a Windows x64 msi, "v24.11.0"; /dist/index.json lists newest first
    static string PickLts(string index)
    {
        foreach (string chunk in Regex.Split(index, "(?=\\{\\s*\"version\")"))
        {
            var v = Regex.Match(chunk, "^\\{\\s*\"version\"\\s*:\\s*\"(v(\\d+)\\.\\d+\\.\\d+)\"");
            if (!v.Success) continue;
            if (int.Parse(v.Groups[2].Value) < MinMajor) continue;
            if (!Regex.IsMatch(chunk, "\"lts\"\\s*:\\s*\"")) continue;
            if (chunk.IndexOf("\"win-x64-msi\"", StringComparison.Ordinal) < 0) continue;
            return v.Groups[1].Value;
        }
        return null;
    }

    static string Sha256(Stream s)
    {
        using (var h = SHA256.Create())
        {
            var b = h.ComputeHash(s);
            var sb = new StringBuilder();
            foreach (byte x in b) sb.Append(x.ToString("x2"));
            return sb.ToString();
        }
    }

    // null when the file has a valid Authenticode signature (WinVerifyTrust) made by OpenJS Foundation, else the failure text
    static string CheckSignature(string file)
    {
        int hr = Trust(file);
        if (hr != 0) return "서명 확인 실패 (" + Code(hr) + ")";
        string who;
        try { who = new X509Certificate2(X509Certificate.CreateFromSignedFile(file)).GetNameInfo(X509NameType.SimpleName, false); }
        catch (Exception) { return "서명 확인 실패 (서명자 없음)"; }
        if (!string.Equals(who, "OpenJS Foundation", StringComparison.OrdinalIgnoreCase)) return "서명자 불일치 (" + who + ")";
        return null;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct WinTrustFileInfo
    {
        public uint cbStruct;
        public string pcwszFilePath;
        public IntPtr hFile;
        public IntPtr pgKnownSubject;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct WinTrustData
    {
        public uint cbStruct;
        public IntPtr pPolicyCallbackData;
        public IntPtr pSIPClientData;
        public uint dwUIChoice;
        public uint fdwRevocationChecks;
        public uint dwUnionChoice;
        public IntPtr pFile;
        public uint dwStateAction;
        public IntPtr hWVTStateData;
        public IntPtr pwszURLReference;
        public uint dwProvFlags;
        public uint dwUIContext;
        public IntPtr pSignatureSettings;
    }

    [DllImport("wintrust.dll", CharSet = CharSet.Unicode)]
    static extern int WinVerifyTrust(IntPtr hwnd, ref Guid action, ref WinTrustData data);

    // WinVerifyTrust, WINTRUST_ACTION_GENERIC_VERIFY_V2, no window, no revocation lookup; 0 = the signature is valid
    static int Trust(string file)
    {
        var fi = new WinTrustFileInfo();
        fi.cbStruct = (uint)Marshal.SizeOf(typeof(WinTrustFileInfo));
        fi.pcwszFilePath = file;
        IntPtr pf = Marshal.AllocHGlobal((int)fi.cbStruct);
        try
        {
            Marshal.StructureToPtr(fi, pf, false);
            var d = new WinTrustData();
            d.cbStruct = (uint)Marshal.SizeOf(typeof(WinTrustData));
            d.dwUIChoice = 2;          // WTD_UI_NONE
            d.fdwRevocationChecks = 0; // WTD_REVOKE_NONE
            d.dwUnionChoice = 1;       // WTD_CHOICE_FILE
            d.pFile = pf;
            d.dwStateAction = 1;       // WTD_STATEACTION_VERIFY
            var action = new Guid("00AAC56B-CD44-11d0-8CC2-00C04FC295EE");
            int r = WinVerifyTrust(new IntPtr(-1), ref action, ref d);
            d.dwStateAction = 2;       // WTD_STATEACTION_CLOSE
            WinVerifyTrust(new IntPtr(-1), ref action, ref d);
            return r;
        }
        finally
        {
            Marshal.DestroyStructure(pf, typeof(WinTrustFileInfo));
            Marshal.FreeHGlobal(pf);
        }
    }

    static HttpWebRequest Req(string url, string method)
    {
        var r = (HttpWebRequest)WebRequest.Create(url);
        r.Method = method;
        r.Timeout = 20000;
        r.ReadWriteTimeout = 30000;
        r.UserAgent = "drive-clean-launcher";
        return r;
    }

    // what went wrong with a web request, in the words of the failure box
    static string WebFailure(Exception e)
    {
        var w = e as WebException;
        if (w == null) return "다운로드 실패";
        switch (w.Status)
        {
            case WebExceptionStatus.NameResolutionFailure:
            case WebExceptionStatus.ConnectFailure:
            case WebExceptionStatus.ProxyNameResolutionFailure:
            case WebExceptionStatus.Timeout:
                return "인터넷 연결 없음";
            case WebExceptionStatus.ProtocolError:
                var resp = w.Response as HttpWebResponse;
                return "다운로드 실패 (HTTP " + (resp == null ? 0 : (int)resp.StatusCode) + ")";
            default:
                return "다운로드 실패 (" + w.Status + ")";
        }
    }

    static string HttpText(string url, out string err)
    {
        err = null;
        try
        {
            using (var resp = Req(url, "GET").GetResponse())
            using (var rd = new StreamReader(resp.GetResponseStream(), new UTF8Encoding(false)))
                return rd.ReadToEnd();
        }
        catch (Exception e) { err = WebFailure(e); return null; }
    }

    static string HttpFile(string url, string dest, Action<string> status)
    {
        try
        {
            using (var resp = Req(url, "GET").GetResponse())
            using (var src = resp.GetResponseStream())
            using (var dst = File.Create(dest))
            {
                long total = resp.ContentLength;
                long done = 0;
                var buf = new byte[81920];
                var clock = Stopwatch.StartNew();
                long lastTick = -1000;
                int n;
                while ((n = src.Read(buf, 0, buf.Length)) > 0)
                {
                    dst.Write(buf, 0, n);
                    done += n;
                    if (clock.ElapsedMilliseconds - lastTick >= 250)
                    {
                        lastTick = clock.ElapsedMilliseconds;
                        status("다운로드 중 " + Mb(done) + (total > 0 ? " / " + Mb(total) : ""));
                    }
                }
                if (total > 0 && done != total) return "다운로드 실패 (크기 불일치)";
            }
            return null;
        }
        catch (Exception e) { return WebFailure(e); }
    }

    static string Mb(long b)
    {
        return (b / 1048576.0).ToString("0.0") + "MB";
    }

    // true when the Node.js download site answers at all (an HTTP error status still means it is reachable)
    static bool Online()
    {
        string bas = Test("DRIVE_CLEAN_SETUP_BASE") ?? DistBase;
        try
        {
            using (Req(bas + "/index.json", "HEAD").GetResponse()) { }
            return true;
        }
        catch (WebException e) { return e.Status == WebExceptionStatus.ProtocolError; }
        catch (Exception) { return false; }
    }

    static string Code(int code)
    {
        return "0x" + code.ToString("X8");
    }

    // ---- running programs ----

    class Result
    {
        public bool Started;
        public bool TimedOut;
        public int Code;
        public string Output = "";
    }

    // runs a program hidden and waits; the text it prints (output and errors) is kept
    static Result Run(string file, string args, int timeoutMs)
    {
        var res = new Result();
        var psi = new ProcessStartInfo(file, args);
        psi.UseShellExecute = false;
        psi.CreateNoWindow = true;
        psi.WindowStyle = ProcessWindowStyle.Hidden;
        psi.RedirectStandardOutput = true;
        psi.RedirectStandardError = true;
        psi.StandardOutputEncoding = new UTF8Encoding(false);   // winget writes UTF-8; a code page would eat characters next to Korean text
        psi.StandardErrorEncoding = new UTF8Encoding(false);
        try
        {
            using (var p = Process.Start(psi))
            {
                res.Started = true;
                var o = p.StandardOutput.ReadToEndAsync();
                var e = p.StandardError.ReadToEndAsync();
                if (!p.WaitForExit(timeoutMs))
                {
                    res.TimedOut = true;
                    try { p.Kill(); } catch (Exception) { }
                    return res;
                }
                p.WaitForExit();
                res.Code = p.ExitCode;
                res.Output = o.Result + "\n" + e.Result;
            }
        }
        catch (Exception) { }
        return res;
    }

    // ---- an update that was cut off ----

    // updates/swap.json (and a copy of it in .update-prev) exists from the first replaced file to the end of the self test. When a start of the program finds it
    // and no helper is at work, the PC stopped in between: every file goes back to the copy in .update-prev.
    // Exit codes: 5 an update is running right now, 6 another window is open, 7 not undone, 8 not undone for the second time.
    static class Undo
    {
        const string Aside = ".update-old", Fresh = ".update-new";

        public static int Run(string dir)
        {
            string home = Environment.GetEnvironmentVariable("DRIVE_CLEAN_HOME");
            if (string.IsNullOrEmpty(home)) home = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "drive-clean");
            string updates = Path.Combine(home, "updates"), marker = Path.Combine(updates, "swap.json"), pending = Path.Combine(updates, "pending.json");
            // the record next to the copies goes along when the folder is moved; the one in the state folder knows the old place
            string prev = Path.Combine(dir, ".update-prev"), own = Path.Combine(prev, "swap.json");
            bool here = File.Exists(own);
            if (!here && !File.Exists(marker) && !File.Exists(pending)) return 0;
            if (HelperBusy(Path.Combine(updates, @"helper\node.exe"))) { Show("업데이트 적용 중\n잠시 뒤 다시 시작됩니다.", MessageBoxIcon.Information); return 5; }
            var known = Record(marker);
            var m = here ? Record(own) ?? (known != null && Same(Text(known, "pkgDir"), dir) ? known : FromCopies(dir, prev)) : known;
            if (m == null) return 0;          // nothing was replaced yet: the server tidies up

            string other = Text(m, "pkgDir");
            if (!here && !Same(other, dir))
            {
                bool there = false;
                try { there = File.Exists(Path.Combine(other, Title + ".exe")) || !Directory.Exists(Path.GetPathRoot(Path.GetFullPath(other))); } catch (Exception) { }      // or on a drive that is not connected now
                if (there) { Show("다른 폴더의 업데이트가 중단됨\n" + other + "\n그 폴더의 " + Title + ".exe를 실행하면 복구됩니다.", MessageBoxIcon.Warning); return 0; }
                Drop(marker); Drop(pending);
                Show("중단된 업데이트 기록 삭제됨\n없는 폴더: " + other, MessageBoxIcon.Information);
                return 0;
            }
            if (WindowOpen(home)) { Show("업데이트 복구 대기\n열린 창을 닫고 다시 실행하세요.", MessageBoxIcon.Warning); return 6; }

            // the record of the state folder goes when it tells of the same swap (or cannot be read); one of another folder stays
            bool mine = known == null || Same(Text(known, "pkgDir"), dir) || Text(known, "at") == Text(m, "at");
            int tries = 0;
            try { tries = Convert.ToInt32(m.ContainsKey("tries") ? m["tries"] : 0); } catch (Exception) { }
            if (tries >= 2 && Whole(dir)) { Drop(own); if (mine) Drop(marker); Drop(pending); return 0; }      // unpacked anew by hand
            try
            {
                Restore(dir, prev, Names(m, "tracked"), Names(m, "placed"));
                var r = new Dictionary<string, object>();
                r["ok"] = false; r["action"] = Text(m, "action"); r["from"] = Text(m, "from"); r["to"] = Text(m, "to");
                r["rolledBack"] = true; r["reason"] = "interrupted"; r["detail"] = ""; r["at"] = Now(); r["acked"] = false;
                Write(Path.Combine(updates, "last-swap.json"), r);
                Drop(own); if (mine) Drop(marker); Drop(pending);
                Log(updates, "launcher: cut-off swap undone, back to " + Text(m, "from"));
                Out("[복구] " + Text(m, "from"));
                return 0;
            }
            catch (Exception e)
            {
                Log(updates, "launcher: undo failed (" + (tries + 1) + "): " + e.Message);
                m["tries"] = tries + 1;
                if (here) try { Write(own, m); } catch (Exception) { }
                if (known != null && mine) try { Write(marker, m); } catch (Exception) { }
                if (tries + 1 >= 2) { Show("업데이트 복구 실패: 다시 설치 필요\n" + e.Message, MessageBoxIcon.Warning); return 8; }
                Show("업데이트 복구 실패\n" + e.Message + "\n다시 실행하면 한 번 더 복구합니다.", MessageBoxIcon.Warning);
                return 7;
            }
        }

        // Every file of the version before comes back, files only the new version has go. Files that are right already are left alone.
        static void Restore(string dir, string backup, List<string> tracked, List<string> placed)
        {
            if (tracked.Count == 0 || !File.Exists(Path.Combine(backup, "version.json"))) throw new IOException("백업 없음");
            foreach (string rel in tracked) if (!File.Exists(At(backup, rel))) throw new IOException("백업에 없는 파일: " + rel);
            foreach (string rel in tracked)
            {
                string from = At(backup, rel), to = At(dir, rel), want = Hash(from);
                if (File.Exists(to) && Hash(to) == want) continue;
                Directory.CreateDirectory(Path.GetDirectoryName(to));
                string tmp = to + Fresh;
                Again(delegate { File.Copy(from, tmp, true); });
                File.SetAttributes(tmp, FileAttributes.Normal);
                Again(delegate { using (var s = new FileStream(tmp, FileMode.Open, FileAccess.ReadWrite)) s.Flush(true); });      // on the disk before the record goes
                if (File.Exists(to))
                {
                    File.SetAttributes(to, FileAttributes.Normal);
                    // a running program (this exe) cannot be deleted, but it can be renamed; the server removes it at a later start
                    try { File.Delete(to); }
                    catch (Exception)
                    {
                        string aside = to + Aside;
                        for (int n = 2; n < 9 && File.Exists(aside); n++) { try { File.Delete(aside); } catch (Exception) { aside = to + Aside + n; } }
                        Again(delegate { File.Move(to, aside); });
                    }
                }
                Again(delegate { File.Move(tmp, to); });
                if (Hash(to) != want) throw new IOException("복구한 파일이 다름: " + rel);
            }
            var keep = new HashSet<string>(tracked, StringComparer.OrdinalIgnoreCase);
            foreach (string rel in placed)
            {
                Drop(At(dir, rel) + Fresh);
                if (!keep.Contains(rel)) Drop(At(dir, rel));
            }
        }

        // the folder is a complete version: every file on its list is there with its hash
        static bool Whole(string dir)
        {
            try
            {
                var list = new JavaScriptSerializer { MaxJsonLength = int.MaxValue }.Deserialize<List<Dictionary<string, object>>>(File.ReadAllText(Path.Combine(dir, "files.json")));
                if (list == null || list.Count == 0 || !File.Exists(Path.Combine(dir, "version.json"))) return false;
                foreach (var f in list) if (!Safe(Text(f, "path")) || Hash(At(dir, Text(f, "path"))) != Text(f, "sha256")) return false;
                return true;
            }
            catch (Exception) { return false; }
        }

        // Windows does not open the file of a running program for writing
        static bool HelperBusy(string exe)
        {
            for (int i = 0; i < 4; i++)
            {
                try { using (new FileStream(exe, FileMode.Open, FileAccess.ReadWrite, FileShare.ReadWrite | FileShare.Delete)) { } return false; }
                catch (FileNotFoundException) { return false; }
                catch (DirectoryNotFoundException) { return false; }
                catch (Exception) { Thread.Sleep(150); }
            }
            return true;
        }

        static bool WindowOpen(string home)
        {
            var l = Read(Path.Combine(home, "server.lock"));
            if (l == null) return false;
            int pid, port;
            if (!int.TryParse(Text(l, "pid"), out pid) || !int.TryParse(Text(l, "port"), out port)) return false;
            try { using (Process.GetProcessById(pid)) { } } catch (Exception) { return false; }
            try
            {
                var req = Req("http://127.0.0.1:" + port + "/api/ping", "GET");
                req.Timeout = 1500;
                req.Proxy = null;
                using (var resp = req.GetResponse())
                using (var rd = new StreamReader(resp.GetResponseStream()))
                    return rd.ReadToEnd().Contains("\"pid\":" + pid);
            }
            catch (Exception) { return false; }
        }

        static Dictionary<string, object> Read(string file)
        {
            try { return new JavaScriptSerializer { MaxJsonLength = int.MaxValue }.Deserialize<Dictionary<string, object>>(File.ReadAllText(file)); }
            catch (Exception) { return null; }
        }

        // a record, or null when it is not there or damaged; one that is held for a moment is asked again
        static Dictionary<string, object> Record(string file)
        {
            if (!File.Exists(file)) return null;
            string text = null;
            try { Again(delegate { text = File.ReadAllText(file); }); } catch (Exception) { return null; }
            try
            {
                var m = new JavaScriptSerializer { MaxJsonLength = int.MaxValue }.Deserialize<Dictionary<string, object>>(text);
                return m != null && m.ContainsKey("tracked") && m["tracked"] is System.Collections.ArrayList && ((System.Collections.ArrayList)m["tracked"]).Count > 0 ? m : null;
            }
            catch (Exception) { return null; }
        }

        // the record made up from the copies, when the written one is damaged: what the version before had comes back
        static Dictionary<string, object> FromCopies(string dir, string prev)
        {
            var tracked = new List<object>();
            foreach (string p in Listed(prev)) tracked.Add(p);
            // no list: nothing is known, nothing is touched (Restore refuses an empty one, and one with a file that is not there)
            if (tracked.Count > 0) { tracked.Add("version.json"); tracked.Add("files.json"); }
            var v = Read(Path.Combine(prev, "version.json"));
            var m = new Dictionary<string, object>();
            m["pkgDir"] = dir; m["action"] = "apply"; m["from"] = v == null ? "" : Text(v, "version"); m["to"] = "";
            m["tracked"] = tracked; m["placed"] = new List<object>(Listed(dir).ToArray()); m["at"] = 0;
            var before = Read(Path.Combine(prev, "swap.json"));       // only how often it failed
            m["tries"] = before != null && before.ContainsKey("tries") ? before["tries"] : 0;
            return m;
        }

        // the paths of the files.json of a folder (none when it is not in order)
        static List<string> Listed(string dir)
        {
            var names = new List<string>();
            try
            {
                var list = new JavaScriptSerializer { MaxJsonLength = int.MaxValue }.Deserialize<List<Dictionary<string, object>>>(File.ReadAllText(Path.Combine(dir, "files.json")));
                foreach (var f in list) { if (!Safe(Text(f, "path"))) return new List<string>(); names.Add(Text(f, "path")); }
            }
            catch (Exception) { return new List<string>(); }
            return names;
        }

        static void Write(string file, Dictionary<string, object> v)
        {
            Directory.CreateDirectory(Path.GetDirectoryName(file));
            string tmp = file + ".launcher.tmp";
            var b = new UTF8Encoding(false).GetBytes(new JavaScriptSerializer { MaxJsonLength = int.MaxValue }.Serialize(v));
            using (var s = new FileStream(tmp, FileMode.Create)) { s.Write(b, 0, b.Length); s.Flush(true); }
            Again(delegate { if (File.Exists(file)) File.Replace(tmp, file, null); else File.Move(tmp, file); });
        }

        static List<string> Names(Dictionary<string, object> m, string key)
        {
            var list = new List<string>();
            var a = m.ContainsKey(key) ? m[key] as System.Collections.IEnumerable : null;
            if (a != null) foreach (object o in a) { string s = o as string; if (!Safe(s)) throw new IOException("기록의 경로 오류: " + s); list.Add(s); }
            return list;
        }

        // a relative path that stays inside the folder
        static bool Safe(string p)
        {
            if (string.IsNullOrEmpty(p) || p.StartsWith("/") || p.IndexOfAny(new char[] { '\\', ':' }) >= 0) return false;
            foreach (string s in p.Split('/')) if (s.Length == 0 || s.TrimEnd('.', ' ').Length != s.Length) return false;
            return true;
        }

        static string Text(Dictionary<string, object> m, string key) { return m.ContainsKey(key) && m[key] != null ? Convert.ToString(m[key], System.Globalization.CultureInfo.InvariantCulture) : ""; }
        static string At(string dir, string rel) { return Path.Combine(dir, rel.Replace('/', '\\')); }
        static string Hash(string file) { using (var s = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete)) return Sha256(s); }
        static long Now() { return (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds; }
        static void Drop(string file) { if (File.Exists(file)) { File.SetAttributes(file, FileAttributes.Normal); Again(delegate { File.Delete(file); }); } }
        static void Log(string updates, string line) { try { File.AppendAllText(Path.Combine(updates, "swap.log"), DateTime.UtcNow.ToString("o") + " " + line + "\n", new UTF8Encoding(false)); } catch (Exception) { } }

        static bool Same(string a, string b)
        {
            try { return string.Equals(Path.GetFullPath(a).TrimEnd('\\', '/'), Path.GetFullPath(b).TrimEnd('\\', '/'), StringComparison.OrdinalIgnoreCase); }
            catch (Exception) { return false; }
        }

        // a virus scanner holds a new file for a moment
        static void Again(Action a)
        {
            for (int i = 0; ; i++)
            {
                try { a(); return; }
                catch (Exception) { if (i >= 5) throw; Thread.Sleep(120 * (i + 1)); }
            }
        }
    }

    // ---- windows (lines on standard output in test mode) ----

    static void Out(string line)
    {
        if (test) outw.WriteLine(line);
    }

    static void Show(string text, MessageBoxIcon icon)
    {
        if (test) { Out("[알림:" + (icon == MessageBoxIcon.Warning ? "경고" : "안내") + "] " + text.Replace("\n", " | ")); return; }
        MessageBox.Show(text, Title, MessageBoxButtons.OK, icon);
    }

    static bool Ask(string text)
    {
        if (test)
        {
            Out("[질문] " + text.Replace("\n", " | "));
            bool yes = Environment.GetEnvironmentVariable("DRIVE_CLEAN_SETUP_ANSWER") == "yes";
            Out("[답] " + (yes ? "예" : "아니오"));
            return yes;
        }
        return MessageBox.Show(text, Title, MessageBoxButtons.YesNo, MessageBoxIcon.Question) == DialogResult.Yes;
    }

    // small window with the state and a moving bar while Node.js installs
    class ProgressForm : Form
    {
        readonly Label state = new Label();
        readonly Label detail = new Label();

        public ProgressForm()
        {
            Text = Title;
            Font = SystemFonts.MessageBoxFont;
            FormBorderStyle = FormBorderStyle.FixedDialog;
            ControlBox = false;
            MaximizeBox = false;
            MinimizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            ClientSize = new Size(360, 98);
            state.Text = "Node.js 설치 중";
            state.Font = new Font(Font, FontStyle.Bold);
            state.SetBounds(16, 14, 328, 22);
            detail.Text = "";
            detail.SetBounds(16, 38, 328, 20);
            var bar = new ProgressBar();
            bar.Style = ProgressBarStyle.Marquee;
            bar.MarqueeAnimationSpeed = 30;
            bar.SetBounds(16, 64, 328, 18);
            Controls.Add(state);
            Controls.Add(detail);
            Controls.Add(bar);
        }

        public void SetStatus(string text)
        {
            try { BeginInvoke(new Action(delegate { detail.Text = text; })); } catch (Exception) { }
        }

        public void Done()
        {
            try { BeginInvoke(new Action(Close)); } catch (Exception) { }
        }
    }

    // One argument for a Windows command line. A folder path never holds a quote; a trailing backslash ("D:\")
    // would escape the closing quote, so it is doubled.
    static string Quote(string s)
    {
        if (s.EndsWith("\\")) s += "\\";
        return "\"" + s + "\"";
    }
}
