using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Windows.Forms;

public class TrafficCheckRemoteClient {
    private const string DEFAULT_SERVER_URL = "http://62.201.232.190:3002/kashf/login.html";

    [STAThread]
    public static void Main(string[] args) {
        try {
            string appDir = AppDomain.CurrentDomain.BaseDirectory;
            string url = ResolveTargetUrl(appDir, args);

            if (!IsServerReachable(url)) {
                DialogResult ans = MessageBox.Show(
                    "ناتوانرێت پەیوەندی بە سێرڤەرەوە بکرێت:\n" + url +
                    "\n\nدڵنیابە لە بوونی ئینتەرنێت و کارکردنی سێرڤەر لەسەر http://62.201.232.190:3002/kashf/.\nئایا دەتەوێت هەر بیکەیتەوە؟",
                    "سیستەمی پشکنینی هاتووچۆ - TrafficCheck",
                    MessageBoxButtons.YesNo,
                    MessageBoxIcon.Warning
                );
                if (ans != DialogResult.Yes) {
                    return;
                }
            }

            string browser = FindBrowserExecutable();
            string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            string profileDir = Path.Combine(localAppData, "TrafficCheck", "RemoteWebViewProfileKashf");
            if (!Directory.Exists(profileDir)) {
                try { Directory.CreateDirectory(profileDir); } catch { }
            }

            if (string.IsNullOrEmpty(browser)) {
                Process.Start(url);
            } else {
                ProcessStartInfo psi = new ProcessStartInfo();
                psi.FileName = browser;
                psi.Arguments = string.Format(
                    "--user-data-dir=\"{0}\" --kiosk-printing --no-first-run --no-default-browser-check --disable-background-mode --app={1} --window-size=1460,860",
                    profileDir,
                    url
                );
                psi.WorkingDirectory = appDir;
                psi.UseShellExecute = true;
                Process.Start(psi);
            }
        } catch (Exception ex) {
            MessageBox.Show(
                "کێشەیەک ڕوویدا لە کاتی کردنەوەی بەرنامە:\n" + ex.Message,
                "هەڵە - TrafficCheck",
                MessageBoxButtons.OK,
                MessageBoxIcon.Error
            );
        }
    }

    private static string ResolveTargetUrl(string appDir, string[] args) {
        if (args != null) {
            foreach (string arg in args) {
                if (!string.IsNullOrEmpty(arg) && arg.StartsWith("--url=", StringComparison.OrdinalIgnoreCase)) {
                    string val = arg.Substring(6).Trim();
                    if (!string.IsNullOrEmpty(val)) return val;
                }
            }
        }

        string cfgPath = Path.Combine(appDir, "server_url.txt");
        if (File.Exists(cfgPath)) {
            try {
                string txt = File.ReadAllText(cfgPath).Trim();
                if (!string.IsNullOrEmpty(txt)) return txt;
            } catch { }
        }

        return DEFAULT_SERVER_URL;
    }

    private static bool IsServerReachable(string url) {
        try {
            HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
            req.Timeout = 3500;
            req.Method = "HEAD";
            using (HttpWebResponse res = (HttpWebResponse)req.GetResponse()) {
                return (int)res.StatusCode > 0;
            }
        } catch (WebException ex) {
            if (ex.Response != null) return true;
            return false;
        } catch {
            return false;
        }
    }

    private static string FindBrowserExecutable() {
        string[] edgePaths = new string[] {
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), @"Microsoft\Edge\Application\msedge.exe"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"Microsoft\Edge\Application\msedge.exe"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), @"Microsoft\Edge\Application\msedge.exe")
        };
        foreach (string ep in edgePaths) {
            if (File.Exists(ep)) return ep;
        }

        string[] chromePaths = new string[] {
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"Google\Chrome\Application\chrome.exe"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), @"Google\Chrome\Application\chrome.exe"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), @"Google\Chrome\Application\chrome.exe")
        };
        foreach (string cp in chromePaths) {
            if (File.Exists(cp)) return cp;
        }

        return string.Empty;
    }
}
