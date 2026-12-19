using System.IO;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Media.Imaging;

namespace Cuebolt.WindowsAgent;

internal sealed class CaptureResult
{
    public required string JpegBase64 { get; init; }
    public required string MimeType { get; init; }
    public int Width { get; init; }
    public int Height { get; init; }
    public long CapturedAt { get; init; }
    public required string ForegroundHwnd { get; init; }
    public required string ForegroundWindow { get; init; }
}

/// <summary>
/// Bounded foreground-window JPEG capture for the explicit vision benchmark.
/// This is not an input path and never supplies coordinates or target identity.
/// </summary>
internal static class ScreenCapture
{
    private const uint Srccopy = 0x00CC0020;
    private const int MaxSourceDimension = 4096;

    [StructLayout(LayoutKind.Sequential)]
    private struct RECT
    {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    public static CaptureResult CaptureForeground()
    {
        IntPtr hwnd = NativeMethods.GetForegroundWindow();
        if (hwnd == IntPtr.Zero) throw new InvalidOperationException("No foreground window is available");
        if (!NativeMethods.IsWindowVisible(hwnd) || NativeMethods.IsIconic(hwnd))
            throw new InvalidOperationException("Foreground window is not visible and restored");
        if (!GetWindowRect(hwnd, out RECT rect)) throw new InvalidOperationException("Could not read foreground window bounds");
        int sourceWidth = rect.Right - rect.Left;
        int sourceHeight = rect.Bottom - rect.Top;
        if (sourceWidth <= 0 || sourceHeight <= 0 || sourceWidth > MaxSourceDimension || sourceHeight > MaxSourceDimension)
            throw new InvalidOperationException("Foreground window dimensions exceed the capture safety bound");

        IntPtr screenDc = GetDC(IntPtr.Zero);
        IntPtr memoryDc = IntPtr.Zero;
        IntPtr bitmap = IntPtr.Zero;
        IntPtr previous = IntPtr.Zero;
        try
        {
            if (screenDc == IntPtr.Zero) throw new InvalidOperationException("Could not open the screen DC");
            memoryDc = CreateCompatibleDC(screenDc);
            bitmap = CreateCompatibleBitmap(screenDc, sourceWidth, sourceHeight);
            if (memoryDc == IntPtr.Zero || bitmap == IntPtr.Zero) throw new InvalidOperationException("Could not allocate the capture bitmap");
            previous = SelectObject(memoryDc, bitmap);
            if (!BitBlt(memoryDc, 0, 0, sourceWidth, sourceHeight, screenDc, rect.Left, rect.Top, Srccopy))
                throw new InvalidOperationException("Foreground window capture failed");

            BitmapSource source = Imaging.CreateBitmapSourceFromHBitmap(
                bitmap, IntPtr.Zero, Int32Rect.Empty, BitmapSizeOptions.FromEmptyOptions());
            double scale = Math.Min(1, Math.Min(448.0 / Math.Min(sourceWidth, sourceHeight), 1280.0 / sourceWidth));
            BitmapSource encoded = source;
            if (scale < 0.999)
            {
                var transformed = new TransformedBitmap(source, new ScaleTransform(scale, scale));
                transformed.Freeze();
                encoded = transformed;
            }
            if (encoded.CanFreeze) encoded.Freeze();
            var encoder = new JpegBitmapEncoder { QualityLevel = 72 };
            encoder.Frames.Add(BitmapFrame.Create(encoded));
            using var stream = new MemoryStream();
            encoder.Save(stream);
            string title = WindowTitle(hwnd);
            return new CaptureResult
            {
                JpegBase64 = Convert.ToBase64String(stream.ToArray()),
                MimeType = "image/jpeg",
                Width = encoded.PixelWidth,
                Height = encoded.PixelHeight,
                CapturedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
                ForegroundHwnd = hwnd.ToInt64().ToString(),
                ForegroundWindow = title,
            };
        }
        finally
        {
            if (previous != IntPtr.Zero) SelectObject(memoryDc, previous);
            if (bitmap != IntPtr.Zero) DeleteObject(bitmap);
            if (memoryDc != IntPtr.Zero) DeleteDC(memoryDc);
            if (screenDc != IntPtr.Zero) ReleaseDC(IntPtr.Zero, screenDc);
        }
    }

    private static string WindowTitle(IntPtr hwnd)
    {
        int length = NativeMethods.GetWindowTextLength(hwnd);
        if (length > 8192) throw new InvalidOperationException("Foreground title is too large");
        var builder = new System.Text.StringBuilder(length + 1);
        NativeMethods.GetWindowText(hwnd, builder, builder.Capacity);
        return builder.ToString();
    }

    [DllImport("user32.dll")] private static extern IntPtr GetDC(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern int ReleaseDC(IntPtr hwnd, IntPtr dc);
    [DllImport("user32.dll", SetLastError = true)] private static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
    [DllImport("gdi32.dll")] private static extern IntPtr CreateCompatibleDC(IntPtr dc);
    [DllImport("gdi32.dll")] private static extern IntPtr CreateCompatibleBitmap(IntPtr dc, int width, int height);
    [DllImport("gdi32.dll")] private static extern IntPtr SelectObject(IntPtr dc, IntPtr value);
    [DllImport("gdi32.dll")] private static extern bool DeleteObject(IntPtr value);
    [DllImport("gdi32.dll")] private static extern bool DeleteDC(IntPtr dc);
    [DllImport("gdi32.dll", SetLastError = true)]
    private static extern bool BitBlt(IntPtr destination, int x, int y, int width, int height,
        IntPtr source, int sourceX, int sourceY, uint operation);
}
