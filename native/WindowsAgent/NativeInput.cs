using System.ComponentModel;
using System.Runtime.InteropServices;

namespace Cuebolt.WindowsAgent;

/// <summary>Minimal SendInput mouse injection with virtual-desktop/DPI-safe coordinates.</summary>
internal static class NativeInput
{
    private const uint InputMouse = 0;
    private const uint Move = 0x0001;
    private const uint LeftDown = 0x0002;
    private const uint LeftUp = 0x0004;
    private const uint VirtualDesk = 0x4000;
    private const uint Absolute = 0x8000;

    public static void Click(int x, int y)
    {
        int left = NativeMethods.GetSystemMetrics(NativeMethods.SmXVirtualScreen);
        int top = NativeMethods.GetSystemMetrics(NativeMethods.SmYVirtualScreen);
        int width = NativeMethods.GetSystemMetrics(NativeMethods.SmCxVirtualScreen);
        int height = NativeMethods.GetSystemMetrics(NativeMethods.SmCyVirtualScreen);
        if (width <= 1 || height <= 1) throw new InvalidOperationException("Invalid virtual desktop dimensions");
        if (x < left || y < top || x >= left + width || y >= top + height)
            throw new StaleCommandException("Fresh target center is outside the virtual desktop");

        int dx = Normalize(x - left, width);
        int dy = Normalize(y - top, height);
        var inputs = new[]
        {
            Mouse(InputMouse, dx, dy, Move | Absolute | VirtualDesk),
            Mouse(InputMouse, dx, dy, LeftDown | Absolute | VirtualDesk),
            Mouse(InputMouse, dx, dy, LeftUp | Absolute | VirtualDesk),
        };
        uint sent = SendInput((uint)inputs.Length, inputs, Marshal.SizeOf<INPUT>());
        if (sent != (uint)inputs.Length)
            throw new Win32Exception(Marshal.GetLastWin32Error(), $"SendInput acknowledged {sent}/{inputs.Length} events");
    }

    private static int Normalize(int value, int size) =>
        Math.Clamp((int)Math.Round(value * 65535.0 / (size - 1)), 0, 65535);

    private static INPUT Mouse(uint type, int x, int y, uint flags) => new()
    {
        Type = type,
        Data = new InputUnion
        {
            Mouse = new MOUSEINPUT
            {
                Dx = x,
                Dy = y,
                MouseData = 0,
                Flags = flags,
                Time = 0,
                ExtraInfo = UIntPtr.Zero,
            },
        },
    };

    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint SendInput(uint inputCount, INPUT[] inputs, int size);

    [StructLayout(LayoutKind.Sequential)]
    private struct INPUT
    {
        public uint Type;
        public InputUnion Data;
    }

    [StructLayout(LayoutKind.Explicit)]
    private struct InputUnion
    {
        [FieldOffset(0)] public MOUSEINPUT Mouse;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MOUSEINPUT
    {
        public int Dx;
        public int Dy;
        public uint MouseData;
        public uint Flags;
        public uint Time;
        public UIntPtr ExtraInfo;
    }
}

internal static class NativeMethods
{
    public const int SmXVirtualScreen = 76;
    public const int SmYVirtualScreen = 77;
    public const int SmCxVirtualScreen = 78;
    public const int SmCyVirtualScreen = 79;

    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint processId);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool IsWindowVisible(IntPtr hwnd);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool IsIconic(IntPtr hwnd);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetWindowTextLength(IntPtr hwnd);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetWindowText(IntPtr hwnd, System.Text.StringBuilder text, int maxCount);

    [DllImport("user32.dll")]
    public static extern int GetSystemMetrics(int index);

}
