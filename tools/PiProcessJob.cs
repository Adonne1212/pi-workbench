using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;
using Microsoft.Win32.SafeHandles;

// Each invocation operates on a fresh, controller-generated job name.
internal static class PiProcessJob
{
    [StructLayout(LayoutKind.Sequential)]
    private struct Accounting
    {
        public long UserTime, KernelTime, PeriodUserTime, PeriodKernelTime;
        public uint PageFaults, TotalProcesses, ActiveProcesses, TerminatedProcesses;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateJobObject(IntPtr security, string name);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle OpenJobObject(uint access, bool inherit, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern SafeFileHandle OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(SafeFileHandle job, SafeFileHandle process);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool DuplicateHandle(IntPtr source, SafeFileHandle handle, SafeFileHandle target,
        out IntPtr copy, uint access, bool inherit, uint options);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool QueryInformationJobObject(SafeFileHandle job, int type,
        out Accounting accounting, int size, IntPtr returned);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateJobObject(SafeFileHandle job, uint code);

    private static void Check(bool success)
    {
        if (!success) throw new Win32Exception(Marshal.GetLastWin32Error());
    }

    private static void Attach(string name, int pid)
    {
        const uint setQuota = 0x100, terminate = 1, duplicateHandle = 0x40;
        using (var root = OpenProcess(setQuota | terminate | duplicateHandle, false, pid))
        {
            Check(!root.IsInvalid);
            using (var job = CreateJobObject(IntPtr.Zero, name))
            {
                int creationError = Marshal.GetLastWin32Error();
                Check(!job.IsInvalid);
                if (creationError == 183) throw new InvalidOperationException("Job already exists");
                // Keep a non-inheritable handle in Pi until its process exits.
                IntPtr copy;
                Check(DuplicateHandle(new IntPtr(-1), job, root, out copy, 0, false, 2));
                Check(AssignProcessToJobObject(job, root));
            }
        }
    }

    private static Accounting Read(SafeFileHandle job)
    {
        Accounting counts;
        Check(QueryInformationJobObject(job, 1, out counts, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero));
        return counts;
    }

    private static void Stop(string name)
    {
        const uint query = 4, terminate = 8;
        var timer = Stopwatch.StartNew();
        // A pause can arrive while Node is still running its startup hook.
        while (timer.ElapsedMilliseconds < 5000)
        {
            using (var job = OpenJobObject(query | terminate, false, name))
            {
                if (job.IsInvalid) {
                    if (Marshal.GetLastWin32Error() != 2) Check(false);
                } else if (Read(job).TotalProcesses > 0) {
                    Check(TerminateJobObject(job, 1));
                    while (Read(job).ActiveProcesses != 0) {
                        if (timer.ElapsedMilliseconds >= 5000) throw new TimeoutException();
                        Thread.Sleep(10);
                    }
                    return;
                }
            }
            Thread.Sleep(10);
        }
        throw new TimeoutException();
    }

    [DllImport("ntdll.dll")]
    private static extern int NtQuerySystemInformation(int infoClass, IntPtr buffer, int length, out int returned);

    // SystemBootEnvironmentInformation starts with the boot identifier (GUID).
    private static string BootId()
    {
        IntPtr buffer = Marshal.AllocHGlobal(64);
        try {
            int length;
            if (NtQuerySystemInformation(90, buffer, 64, out length) != 0 || length < 16)
                throw new InvalidOperationException("Boot identity unavailable");
            return ((Guid)Marshal.PtrToStructure(buffer, typeof(Guid))).ToString("D");
        } finally { Marshal.FreeHGlobal(buffer); }
    }

    private static bool IsEmpty(string name)
    {
        using (var job = OpenJobObject(4, false, name)) {
            if (job.IsInvalid) {
                if (Marshal.GetLastWin32Error() == 2) return true;
                Check(false);
            }
            var counts = Read(job);
            return counts.TotalProcesses > 0 && counts.ActiveProcesses == 0;
        }
    }

    public static int Main(string[] args)
    {
        try {
            if (args.Length == 1 && args[0] == "identity") {
                Console.WriteLine(BootId() + " " + Process.GetCurrentProcess().SessionId);
                return 0;
            }
            if (args.Length < 2) return 2;
            string name = @"Local\PiWorkbench-" + Guid.ParseExact(args[1], "D").ToString("D");
            if (args[0] == "attach" && args.Length == 3) Attach(name, int.Parse(args[2]));
            else if (args[0] == "empty" && args.Length == 2) Console.WriteLine(IsEmpty(name) ? "empty" : "active");
            else if (args[0] == "stop" && args.Length == 2) Stop(name);
            else return 2;
            return 0;
        } catch (TimeoutException) {
            return 3;
        } catch (Exception error) {
            Console.Error.WriteLine(error.Message);
            return 1;
        }
    }
}
