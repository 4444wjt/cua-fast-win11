using System;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Runtime.Serialization.Json;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Xml;

// Built with the inbox Framework compiler. No package restore or PowerShell host.
internal static class Guard
{
    private const string Build = "__CUA_SOURCE_SHA256__"; // substituted in the private build directory
    private const int IdleMs = 10 * 60 * 1000, MaxRequestMs = 4500, FrameLimit = 4096;
    private static readonly IntPtr Zero = IntPtr.Zero, TopMost = new IntPtr(-1), NotTopMost = new IntPtr(-2);

    [DllImport("user32.dll")] private static extern bool IsWindow(IntPtr h);
    [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] private static extern bool ShowWindow(IntPtr h, int command);
    [DllImport("user32.dll")] private static extern void SwitchToThisWindow(IntPtr h, bool altTab);
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string cls, string title);
    [DllImport("user32.dll")] private static extern int GetWindowLong(IntPtr h, int index);
    [DllImport("user32.dll")] private static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int height, uint flags);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] private static extern bool AttachThreadInput(uint from, uint to, bool attach);
    [StructLayout(LayoutKind.Sequential)] private struct POINT { public int X, Y; }
    [DllImport("user32.dll")] private static extern bool BringWindowToTop(IntPtr h);
    [DllImport("user32.dll")] private static extern bool GetCursorPos(out POINT pt);
    [DllImport("user32.dll")] private static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] private static extern IntPtr GetProcessWindowStation();
    [DllImport("user32.dll")] private static extern IntPtr GetThreadDesktop(uint tid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern bool GetUserObjectInformation(IntPtr hObj, int index, StringBuilder info, int len, out int needed);

    private static string UserObjName(IntPtr h)
    {
        var sb = new StringBuilder(128);
        int needed;
        return h != Zero && GetUserObjectInformation(h, 2, sb, sb.Capacity * 2, out needed) ? sb.ToString() : "";
    }

    private static string DesktopTag()
    {
        string ws = UserObjName(GetProcessWindowStation());
        string dk = UserObjName(GetThreadDesktop(GetCurrentThreadId()));
        if (string.Equals(ws, "WinSta0", StringComparison.OrdinalIgnoreCase)
            && string.Equals(dk, "Default", StringComparison.OrdinalIgnoreCase))
            return "default";
        using (var sha = SHA256.Create())
        {
            byte[] h = sha.ComputeHash(Encoding.UTF8.GetBytes(ws + "/" + dk));
            var sb = new StringBuilder(10);
            for (int i = 0; i < 5; i++) sb.Append(h[i].ToString("x2"));
            return sb.ToString();
        }
    }

    private static bool WaitForeground(IntPtr target, int budgetMs)
    {
        if (GetForegroundWindow() == target) return true;
        var clock = Stopwatch.StartNew();
        int remaining;
        while ((remaining = budgetMs - (int)clock.ElapsedMilliseconds) > 0)
        {
            Thread.Sleep(Math.Min(5, remaining));
            if (GetForegroundWindow() == target) return true;
        }
        return false;
    }

    private static bool InvokeForceForeground(IntPtr target)
    {
        if (target == Zero || !IsWindow(target)) return false;
        IntPtr fg = GetForegroundWindow();
        if (fg == target) return true;
        uint pid, mine = GetCurrentThreadId();
        uint thread = fg == Zero ? 0 : GetWindowThreadProcessId(fg, out pid);
        bool attached = thread != 0 && thread != mine && AttachThreadInput(thread, mine, true);
        try
        {
            SetWindowPos(target, TopMost, 0, 0, 0, 0, 0x0043);
            SetWindowPos(target, NotTopMost, 0, 0, 0, 0, 0x0043);
            BringWindowToTop(target);
            SetForegroundWindow(target);
            if (WaitForeground(target, 50)) return true;
            SwitchToThisWindow(target, true);
            SetForegroundWindow(target);
            return WaitForeground(target, 80);
        }
        finally { if (attached) AttachThreadInput(thread, mine, false); }
    }

    private static int VisibleOverlays(bool hide)
    {
        int count = 0;
        IntPtr overlay = Zero;
        while ((overlay = FindWindowEx(Zero, overlay, "Cua.AgentCursorOverlay", null)) != Zero)
        {
            if (!IsWindowVisible(overlay)) continue;
            if (hide) ShowWindow(overlay, 0);
            count++;
        }
        return count;
    }

    private static string Hex(int style) { return "0x" + unchecked((uint)style).ToString("x"); }

    private static void HealTray(XmlWriter w)
    {
        IntPtr tray = FindWindowEx(Zero, Zero, "Shell_TrayWnd", null);
        int style = tray == Zero ? 0 : GetWindowLong(tray, -20);
        bool repair = tray != Zero && (style & 0x8) == 0;
        if (repair)
        {
            SetWindowPos(tray, TopMost, 0, 0, 0, 0, 0x0053);
            style = GetWindowLong(tray, -20);
        }
        Put(w, "taskbarRestored", repair);
        Put(w, "taskbarTopMost", (style & 0x8) != 0);
        Put(w, "trayExHex", Hex(style));
    }

    private static void Probe(IntPtr target, XmlWriter w)
    {
        Put(w, "foregroundHwnd", GetForegroundWindow().ToInt64());
        bool valid = target != Zero && IsWindow(target);
        Put(w, "targetHwnd", target.ToInt64());
        Put(w, "targetIsIconic", valid && IsIconic(target));
        Put(w, "targetVisible", valid && IsWindowVisible(target));
        IntPtr tray = FindWindowEx(Zero, Zero, "Shell_TrayWnd", null);
        int style = tray == Zero ? 0 : GetWindowLong(tray, -20);
        Put(w, "trayHwnd", tray.ToInt64());
        Put(w, "trayVisible", tray != Zero && IsWindowVisible(tray));
        Put(w, "trayExHex", Hex(style));
        Put(w, "trayTopMost", (style & 0x8) != 0);
        Put(w, "overlayCount", VisibleOverlays(false));
        POINT pt;
        bool hasCursor = GetCursorPos(out pt);
        Put(w, "hasCursor", hasCursor);
        Put(w, "cursorX", hasCursor ? pt.X : 0);
        Put(w, "cursorY", hasCursor ? pt.Y : 0);
    }

    private static void Unocclude(IntPtr target, bool restoreIfMinimized, XmlWriter w)
    {
        bool valid = IsWindow(target), minimized = valid && IsIconic(target), fgOk = false;
        string reason = null;
        if (!valid) reason = "invalid_hwnd";
        else if (minimized && !restoreIfMinimized) reason = "window_minimized";
        else
        {
            bool alreadyForeground = GetForegroundWindow() == target;
            if (minimized)
            {
                ShowWindow(target, 9);
                WaitForeground(target, 80);
            }
            fgOk = InvokeForceForeground(target);
            if (!alreadyForeground && fgOk) Thread.Sleep(35); // DWM settle only after a real transition
        }
        IntPtr now = GetForegroundWindow();
        Put(w, "ok", valid && now == target);
        Put(w, "reason", reason);
        Put(w, "hwnd", target.ToInt64());
        Put(w, "setForegroundOk", fgOk);
        Put(w, "nowFg", now.ToInt64());
        Put(w, "isForeground", now == target);
        Put(w, "wasMinimized", minimized);
        Put(w, "overlaysHidden", VisibleOverlays(true));
        HealTray(w);
    }

    private static void Restore(IntPtr prev, bool restoreCursor, int prevCursorX, int prevCursorY, XmlWriter w)
    {
        int hidden = VisibleOverlays(true);
        if (restoreCursor) SetCursorPos(prevCursorX, prevCursorY);
        bool restored = prev != Zero && IsWindow(prev) && IsWindowVisible(prev) && !IsIconic(prev)
            && InvokeForceForeground(prev);
        bool cursorRestored = restoreCursor && SetCursorPos(prevCursorX, prevCursorY);
        Put(w, "ok", true);
        Put(w, "prevFgHwnd", prev.ToInt64());
        Put(w, "restored", restored);
        Put(w, "cursorRestored", cursorRestored);
        Put(w, "overlaysHidden", hidden);
        HealTray(w);
        Put(w, "nowFg", GetForegroundWindow().ToInt64());
    }

    // Streaming BCL JSON avoids a reflection serializer/config load in the cold --once process.
    private sealed class Request
    {
        internal string Op, Source;
        internal long Hwnd, PrevFgHwnd;
        internal bool RestoreIfMinimized, RestoreCursor;
        internal int PrevCursorX, PrevCursorY;
        internal int TimeoutMs = MaxRequestMs;

        internal static Request Parse(byte[] data, int length)
        {
            if (length == 0 || length > FrameLimit) throw new InvalidDataException();
            var q = new Request();
            using (var r = JsonReaderWriterFactory.CreateJsonReader(data, 0, length, XmlDictionaryReaderQuotas.Max))
            {
                r.MoveToContent();
                r.ReadStartElement("root");
                while (r.MoveToContent() == XmlNodeType.Element)
                {
                    switch (r.LocalName)
                    {
                        case "op": q.Op = r.ReadElementContentAsString(); break;
                        case "hwnd": q.Hwnd = r.ReadElementContentAsLong(); break;
                        case "prevFgHwnd": q.PrevFgHwnd = r.ReadElementContentAsLong(); break;
                        case "restoreIfMinimized": q.RestoreIfMinimized = r.ReadElementContentAsBoolean(); break;
                        case "restoreCursor": q.RestoreCursor = r.ReadElementContentAsBoolean(); break;
                        case "prevCursorX": q.PrevCursorX = r.ReadElementContentAsInt(); break;
                        case "prevCursorY": q.PrevCursorY = r.ReadElementContentAsInt(); break;
                        case "build": q.Source = r.ReadElementContentAsString(); break;
                        case "timeoutMs": q.TimeoutMs = Math.Max(1, Math.Min(MaxRequestMs, r.ReadElementContentAsInt())); break;
                        default: r.Skip(); break;
                    }
                }
                r.ReadEndElement();
            }
            return q;
        }
    }

    private static void Field(XmlWriter w, string name, string type, string text)
    {
        w.WriteStartElement(name);
        w.WriteAttributeString("type", type);
        if (text != null) w.WriteString(text);
        w.WriteEndElement();
    }
    private static void Put(XmlWriter w, string key, bool val) { Field(w, key, "boolean", XmlConvert.ToString(val)); }
    private static void Put(XmlWriter w, string key, long val) { Field(w, key, "number", XmlConvert.ToString(val)); }
    private static void Put(XmlWriter w, string key, string val) { Field(w, key, val == null ? "null" : "string", val); }

    private static byte[] Execute(Request q)
    {
        using (var output = new MemoryStream(256))
        using (var w = JsonReaderWriterFactory.CreateJsonWriter(output))
        {
            w.WriteStartElement("root");
            w.WriteAttributeString("type", "object");
            switch (q.Op)
            {
                case "probe": Probe(new IntPtr(q.Hwnd), w); break;
                case "unocclude": Unocclude(new IntPtr(q.Hwnd), q.RestoreIfMinimized, w); break;
                case "restore": Restore(new IntPtr(q.PrevFgHwnd), q.RestoreCursor, q.PrevCursorX, q.PrevCursorY, w); break;
                default: throw new InvalidDataException();
            }
            Put(w, "desktopTag", DesktopTag());
            w.WriteEndElement();
            w.Flush();
            output.WriteByte(10);
            return output.ToArray();
        }
    }

    private static PipeSecurity LocalPipeSecurity()
    {
        var acl = new PipeSecurity();
        acl.SetAccessRuleProtection(true, false);
        acl.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.NetworkSid, null),
            PipeAccessRights.FullControl, AccessControlType.Deny));
        using (var identity = WindowsIdentity.GetCurrent())
        {
            // Prefer the logon SID: a second desktop session must not heal this session's tray.
            SecurityIdentifier owner = identity.User;
            foreach (SecurityIdentifier group in identity.Groups)
                if (group.IsWellKnown(WellKnownSidType.LogonIdsSid)) { owner = group; break; }
            acl.AddAccessRule(new PipeAccessRule(owner, PipeAccessRights.FullControl, AccessControlType.Allow));
        }
        return acl;
    }

    private static MutexSecurity LocalMutexSecurity()
    {
        var acl = new MutexSecurity();
        acl.SetAccessRuleProtection(true, false);
        using (var identity = WindowsIdentity.GetCurrent())
        {
            SecurityIdentifier owner = identity.User;
            foreach (SecurityIdentifier group in identity.Groups)
                if (group.IsWellKnown(WellKnownSidType.LogonIdsSid)) { owner = group; break; }
            acl.AddAccessRule(new MutexAccessRule(owner, MutexRights.FullControl, AccessControlType.Allow));
        }
        return acl;
    }

    private sealed class Server
    {
        private readonly object desktop = new object();
        private readonly ManualResetEvent stop = new ManualResetEvent(false);
        private Timer idle;
        private int idleMs = IdleMs;
        private int active;

        private void TouchIdle()
        {
            var t = idle;
            if (t != null)
            {
                try { t.Change(idleMs, Timeout.Infinite); }
                catch (ObjectDisposedException) { }
            }
        }

        // Accept the next client before servicing this one. A partial line must not block other clients.
        private async void Serve(NamedPipeServerStream pipe)
        {
            using (pipe)
            try
            {
                byte[] buf = new byte[FrameLimit];
                int used = 0, n;
                while (used < buf.Length && (n = await pipe.ReadAsync(buf, used, buf.Length - used).ConfigureAwait(false)) != 0)
                {
                    used += n;
                    int lf;
                    while ((lf = Array.IndexOf(buf, (byte)10, 0, used)) >= 0)
                    {
                        Request q = Request.Parse(buf, lf);
                        if (q.Source != null && q.Source != Build)
                        {
                            // Never apply a desktop operation from a different source revision.
                            byte[] stale = Encoding.ASCII.GetBytes("{\"guardStale\":true}\n");
                            pipe.Write(stale, 0, stale.Length);
                            pipe.Flush();
                            stop.Set();
                            return;
                        }
                        byte[] reply;
                        int watchdogMs = q.TimeoutMs > 0 ? Math.Max(50, q.TimeoutMs) : 5000;
                        int completed = 0;
                        lock (desktop)
                        using (new Timer(_ => { if (Interlocked.CompareExchange(ref completed, 1, 0) == 0) stop.Set(); }, null, watchdogMs, Timeout.Infinite))
                            reply = Execute(q);
                        Interlocked.Exchange(ref completed, 1);
                        TouchIdle();
                        pipe.Write(reply, 0, reply.Length);
                        pipe.Flush();
                        used -= lf + 1;
                        Buffer.BlockCopy(buf, lf + 1, buf, 0, used);
                    }
                }
            }
            catch (IOException) { } // closed client
            catch (XmlException) { } // malformed frame: EOF, not a successful guard response
            catch (Exception) { } // isolate a failed request from other clients
            finally
            {
                Interlocked.Decrement(ref active);
                TouchIdle();
            }
        }

        internal void Run(string name)
        {
            idleMs = DesktopTag() == "default" ? IdleMs : 15000;
            PipeSecurity security = LocalPipeSecurity();
            Func<NamedPipeServerStream> listen = () => new NamedPipeServerStream(name, PipeDirection.InOut,
                NamedPipeServerStream.MaxAllowedServerInstances, PipeTransmissionMode.Byte, PipeOptions.Asynchronous,
                FrameLimit, FrameLimit, security);
            NamedPipeServerStream listener = listen();
            try
            {
                // Warm only the read-only operation and codec alongside the first --once call.
                byte[] sample = Encoding.ASCII.GetBytes("{\"op\":\"probe\"}");
                Execute(Request.Parse(sample, sample.Length));
                using (idle = new Timer(_ => { if (Interlocked.CompareExchange(ref active, 0, 0) == 0) stop.Set(); else TouchIdle(); }, null, idleMs, Timeout.Infinite))
                while (!stop.WaitOne(0))
                {
                    var pending = listener.WaitForConnectionAsync();
                    if (WaitHandle.WaitAny(new[] { (WaitHandle)stop, ((IAsyncResult)pending).AsyncWaitHandle }) == 0)
                        return; // disposing the listener cancels the still-pending accept
                    pending.GetAwaiter().GetResult();
                    pending.Dispose(); // the accept owns its wait handle until completion
                    var client = listener;
                    listener = listen();
                    Interlocked.Increment(ref active);
                    if (!ThreadPool.QueueUserWorkItem(_ => Serve(client)))
                    {
                        Interlocked.Decrement(ref active);
                        client.Dispose();
                    }
                }
            }
            finally { listener.Dispose(); }
        }
    }

    public static int Main(string[] args)
    {
        if (args.Length != 2) return 2;
        try
        {
            if (args[0] == "--once")
            {
                byte[] data = Convert.FromBase64String(args[1]);
                Request q = Request.Parse(data, data.Length);
                if (q.Source != null && q.Source != Build) return 3;
                byte[] line = Execute(q);
                Console.OpenStandardOutput().Write(line, 0, line.Length);
                return 0;
            }
            if (args[0] != "--daemon") return 2;
            bool first;
            using (var owner = new Mutex(false, @"Local\" + args[1] + "-owner", out first, LocalMutexSecurity()))
            {
                bool acquired = false;
                try { acquired = owner.WaitOne(1200); }
                catch (AbandonedMutexException) { acquired = true; }
                if (acquired)
                {
                    try { new Server().Run(args[1]); }
                    finally { try { owner.ReleaseMutex(); } catch { } }
                }
            }
            return 0;
        }
        catch (Exception e) { Console.Error.WriteLine(e.GetType().Name); return 1; }
    }
}
