param(
    [Parameter(Mandatory=$true)][long]$Source,
    [Parameter(Mandatory=$true)][int]$ClientX,
    [Parameter(Mandatory=$true)][int]$ClientY,
    [Parameter(Mandatory=$true)][string]$File
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Windows.Forms,System.Drawing -TypeDefinition @'
using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Windows.Forms;

public static class FileDragProbe {
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] private static extern bool ClientToScreen(IntPtr window, ref Point point);
    [DllImport("user32.dll")] private static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] private static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] private static extern void mouse_event(uint flags, uint x, uint y, uint data, UIntPtr extra);

    private static void Button(uint flags) { mouse_event(flags, 0, 0, 0, UIntPtr.Zero); }
    public static void Run(long handle, int x, int y, string file) {
        SetProcessDPIAware();
        IntPtr source = new IntPtr(handle);
        Point start = new Point(x, y);
        if (!ClientToScreen(source, ref start)) throw new Exception("Cannot resolve source coordinates.");
        Rectangle screen = Screen.FromPoint(start).WorkingArea;
        int targetLeft = Math.Min(start.X + 180, screen.Right - 170);
        if (targetLeft < start.X + 55) throw new Exception("Insufficient exposed source area.");
        using (Form target = new Form()) {
            target.Text = "Winfinder drag target";
            target.StartPosition = FormStartPosition.Manual;
            target.Bounds = new Rectangle(targetLeft, Math.Max(screen.Top + 4, start.Y - 25), 158, 150);
            target.AllowDrop = true;
            bool received = false;
            target.DragEnter += (sender, ev) => {
                if (ev.Data.GetDataPresent(DataFormats.FileDrop)) ev.Effect = DragDropEffects.Copy;
            };
            target.DragDrop += (sender, ev) => {
                var files = ev.Data.GetData(DataFormats.FileDrop) as string[];
                received = files != null && files.Length == 1 && String.Equals(files[0], file, StringComparison.OrdinalIgnoreCase);
            };
            Exception failure = null;
            int step = 0;
            using (Timer timer = new Timer { Interval = 275 }) {
                timer.Tick += (sender, ev) => {
                    try {
                        switch (step++) {
                            case 0:
                                target.Activate();
                                SetForegroundWindow(target.Handle);
                                break;
                            case 1:
                                if (GetForegroundWindow() != target.Handle) throw new Exception("Target could not become foreground.");
                                SetCursorPos(start.X, start.Y);
                                Button(2);
                                break;
                            case 2:
                                if (GetForegroundWindow() != target.Handle) throw new Exception("Foreground changed on press: " + GetForegroundWindow() + ", source " + source + ", target " + target.Handle);
                                SetCursorPos(start.X + 30, start.Y);
                                break;
                            case 3:
                                if (GetForegroundWindow() != target.Handle) throw new Exception("Starting the drag raised Winfinder.");
                                SetCursorPos(target.Left + 70, target.Top + 65);
                                break;
                            case 4:
                                if (GetForegroundWindow() != target.Handle) throw new Exception("The target lost foreground during hover.");
                                Button(4);
                                break;
                            case 5:
                                if (!received) throw new Exception("Target did not receive the file through native drag/drop.");
                                if (GetForegroundWindow() != target.Handle) throw new Exception("Drop raised Winfinder.");
                                Console.WriteLine("NATIVE DRAG PASS: target remained foreground and received the file");
                                SetCursorPos(start.X, start.Y);
                                Button(2);
                                break;
                            case 6:
                                if (GetForegroundWindow() != target.Handle) throw new Exception("The file press activated before release.");
                                Button(4);
                                break;
                            case 7:
                                if (GetForegroundWindow() != source) throw new Exception("Ordinary file click did not activate Winfinder.");
                                Console.WriteLine("NATIVE CLICK PASS: the source activates after ordinary click");
                                target.Close();
                                break;
                        }
                    } catch (Exception ex) {
                        failure = ex;
                        Button(4);
                        target.Close();
                    }
                };
                target.Shown += (sender, ev) => timer.Start();
                Application.Run(target);
            }
            if (failure != null) throw failure;
        }
    }
}
'@
[FileDragProbe]::Run($Source, $ClientX, $ClientY, $File)
