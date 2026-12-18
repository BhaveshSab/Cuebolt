using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Serialization;
using System.Windows;
using System.Windows.Automation;

namespace Skydive.WindowsAgent;

internal sealed class StaleCommandException(string message) : Exception(message);

internal sealed class RectData
{
    public double X { get; set; }
    public double Y { get; set; }
    public double Width { get; set; }
    public double Height { get; set; }
}

internal sealed class BoundsData
{
    public double Left { get; set; }
    public double Top { get; set; }
    public double Right { get; set; }
    public double Bottom { get; set; }
    public double Width { get; set; }
    public double Height { get; set; }

    public static BoundsData FromRect(Rect value) => new()
    {
        Left = value.Left,
        Top = value.Top,
        Right = value.Right,
        Bottom = value.Bottom,
        Width = value.Width,
        Height = value.Height,
    };

    public bool NearlyEquals(Rect other) =>
        NearlyEqual(Left, other.Left) && NearlyEqual(Top, other.Top) &&
        NearlyEqual(Right, other.Right) && NearlyEqual(Bottom, other.Bottom);

    private static bool NearlyEqual(double left, double right) => Math.Abs(left - right) < 0.01;
}

internal sealed class ElementSnapshot
{
    public required string Id { get; init; }
    public required string AutomationId { get; init; }
    public required string Name { get; init; }
    public required string Label { get; init; }
    public required string ControlType { get; init; }
    public required string Kind { get; init; }
    public bool Enabled { get; init; }
    public required RectData Rect { get; init; }
    public required BoundsData Bounds { get; init; }
    public required int[] RuntimeId { get; init; }

    [JsonIgnore]
    public AutomationElement? Element { get; set; }
}

internal sealed class SnapshotResult
{
    public string SemanticHash { get; set; } = "";
    public required string ForegroundWindow { get; init; }
    public required string ForegroundHwnd { get; init; }
    public uint ForegroundProcessId { get; init; }
    public long CapturedAt { get; init; }
    public bool Truncated { get; set; }
    public List<ElementSnapshot> Elements { get; } = [];
}

internal sealed class ClickResult
{
    public bool Acknowledged { get; init; } = true;
    public required string TargetId { get; init; }
    public required string SemanticHash { get; init; }
    public int X { get; init; }
    public int Y { get; init; }
}

/// <summary>Bounded UI Automation snapshots and fail-closed native click commits.</summary>
internal sealed class AgentBridge(TargetPolicy policy)
{
    private const int MaxElements = 256;
    private const int MaxVisited = 2048;
    private const int MaxQueue = 4096;
    private const int MaxDepth = 10;

    public SnapshotResult Snapshot()
    {
        IntPtr hwnd = NativeMethods.GetForegroundWindow();
        if (hwnd == IntPtr.Zero) throw new InvalidOperationException("No foreground window is available");
        if (!NativeMethods.IsWindowVisible(hwnd) || NativeMethods.IsIconic(hwnd))
            throw new InvalidOperationException("Foreground window is not visible and restored");

        NativeMethods.GetWindowThreadProcessId(hwnd, out uint processId);
        if (processId == (uint)Environment.ProcessId)
            throw new InvalidOperationException("Refusing to capture the helper's own process");

        AutomationElement window = AutomationElement.FromHandle(hwnd)
            ?? throw new InvalidOperationException("UI Automation could not open the foreground window");
        string title = WindowTitle(hwnd);
        var result = new SnapshotResult
        {
            ForegroundWindow = title,
            ForegroundHwnd = hwnd.ToInt64().ToString(),
            ForegroundProcessId = processId,
            CapturedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
        };

        int virtualLeft = NativeMethods.GetSystemMetrics(NativeMethods.SmXVirtualScreen);
        int virtualTop = NativeMethods.GetSystemMetrics(NativeMethods.SmYVirtualScreen);
        int virtualWidth = NativeMethods.GetSystemMetrics(NativeMethods.SmCxVirtualScreen);
        int virtualHeight = NativeMethods.GetSystemMetrics(NativeMethods.SmCyVirtualScreen);
        if (virtualWidth <= 0 || virtualHeight <= 0)
            throw new InvalidOperationException("Invalid virtual desktop dimensions");

        var queue = new Queue<(AutomationElement Element, int Depth)>();
        EnqueueChildren(window, 1, queue, result);
        int visited = 0;
        while (queue.Count > 0 && !result.Truncated)
        {
            if (visited++ >= MaxVisited || result.Elements.Count >= MaxElements)
            {
                result.Truncated = true;
                break;
            }

            var (element, depth) = queue.Dequeue();
            try
            {
                string automationId = element.Current.AutomationId ?? "";
                string name = element.Current.Name ?? "";
                string id = automationId.Length > 0 ? automationId : $"name:{name}";
                var bounds = element.Current.BoundingRectangle;
                bool usableBounds = !bounds.IsEmpty && bounds.Width > 2 && bounds.Height > 2;
                if (id.Length is > 0 and <= 128 && usableBounds && !element.Current.IsOffscreen)
                {
                    string controlType = element.Current.ControlType.ProgrammaticName;
                    result.Elements.Add(new ElementSnapshot
                    {
                        Id = id,
                        AutomationId = automationId,
                        Name = name,
                        Label = Limit(string.IsNullOrWhiteSpace(name) ? automationId : name, 256),
                        ControlType = controlType,
                        Kind = Kind(controlType),
                        Enabled = element.Current.IsEnabled,
                        RuntimeId = element.GetRuntimeId(),
                        Bounds = BoundsData.FromRect(bounds),
                        Rect = new RectData
                        {
                            X = (bounds.Left - virtualLeft) / virtualWidth,
                            Y = (bounds.Top - virtualTop) / virtualHeight,
                            Width = bounds.Width / virtualWidth,
                            Height = bounds.Height / virtualHeight,
                        },
                        Element = element,
                    });
                }
                if (depth < MaxDepth) EnqueueChildren(element, depth + 1, queue, result);
                else if (TreeWalker.ControlViewWalker.GetFirstChild(element) is not null) result.Truncated = true;
            }
            catch (ElementNotAvailableException)
            {
                // A live tree changed while it was being read; never treat it as atomic.
                result.Truncated = true;
            }
            catch (ArgumentException)
            {
                result.Truncated = true;
            }
        }

        result.SemanticHash = ComputeHash(result);
        return result;
    }

    public ClickResult Click(string targetId, string expectedHash)
    {
        if (!policy.IsAllowed(targetId)) throw new UnauthorizedAccessException("Target is not in the native allowlist");
        if (expectedHash.Length != 64) throw new StaleCommandException("A current semantic hash is required before input");
        byte[] expected;
        try { expected = Convert.FromHexString(expectedHash); }
        catch (FormatException) { throw new StaleCommandException("Semantic hash is not valid hex"); }

        SnapshotResult fresh = Snapshot();
        if (fresh.Truncated) throw new StaleCommandException("Refusing input from an incomplete or unstable UI snapshot");
        if (!CryptographicOperations.FixedTimeEquals(expected, Convert.FromHexString(fresh.SemanticHash)))
            throw new StaleCommandException("Stale click rejected: foreground UI semantic hash changed");

        List<ElementSnapshot> matches = fresh.Elements.Where(element => element.Id == targetId).ToList();
        if (matches.Count != 1)
            throw new StaleCommandException(matches.Count == 0 ? "Target disappeared before input" : "Target id is ambiguous before input");
        ElementSnapshot target = matches[0];
        AutomationElement element = target.Element ?? throw new StaleCommandException("Target has no native element handle");

        try
        {
            if (!element.Current.IsEnabled || element.Current.IsOffscreen)
                throw new StaleCommandException("Target is disabled or offscreen before input");
            Rect bounds = element.Current.BoundingRectangle;
            if (!target.Bounds.NearlyEquals(bounds))
                throw new StaleCommandException("Target bounds changed before input");
            if (NativeMethods.GetForegroundWindow().ToInt64().ToString() != fresh.ForegroundHwnd)
                throw new StaleCommandException("Foreground window changed before input");

            int x = (int)Math.Round(bounds.Left + bounds.Width / 2);
            int y = (int)Math.Round(bounds.Top + bounds.Height / 2);
            AutomationElement? hit = AutomationElement.FromPoint(new Point(x, y));
            if (!IsSelfOrAncestor(hit, element))
                throw new StaleCommandException("Hit test does not resolve to the allowed target or its child");

            // Last synchronous fence immediately before SendInput. No await occurs in this process.
            if (!target.Bounds.NearlyEquals(element.Current.BoundingRectangle) ||
                !element.Current.IsEnabled || element.Current.IsOffscreen ||
                NativeMethods.GetForegroundWindow().ToInt64().ToString() != fresh.ForegroundHwnd)
                throw new StaleCommandException("Final pre-input fence failed");

            NativeInput.Click(x, y);
            return new ClickResult { TargetId = targetId, SemanticHash = fresh.SemanticHash, X = x, Y = y };
        }
        catch (ElementNotAvailableException error)
        {
            throw new StaleCommandException($"Target vanished before input: {error.Message}");
        }
    }

    private static void EnqueueChildren(
        AutomationElement parent,
        int depth,
        Queue<(AutomationElement Element, int Depth)> queue,
        SnapshotResult result)
    {
        try
        {
            AutomationElement? child = TreeWalker.ControlViewWalker.GetFirstChild(parent);
            while (child is not null)
            {
                if (queue.Count >= MaxQueue)
                {
                    result.Truncated = true;
                    return;
                }
                queue.Enqueue((child, depth));
                child = TreeWalker.ControlViewWalker.GetNextSibling(child);
            }
        }
        catch (ElementNotAvailableException) { result.Truncated = true; }
    }

    private static bool IsSelfOrAncestor(AutomationElement? hit, AutomationElement target)
    {
        if (hit is null) return false;
        int[] targetId = target.GetRuntimeId();
        AutomationElement? current = hit;
        for (int depth = 0; current is not null && depth < 32; depth++)
        {
            if (current.GetRuntimeId().AsSpan().SequenceEqual(targetId)) return true;
            current = TreeWalker.ControlViewWalker.GetParent(current);
        }
        return false;
    }

    private static string ComputeHash(SnapshotResult snapshot)
    {
        var canonical = new
        {
            window = snapshot.ForegroundHwnd,
            process = snapshot.ForegroundProcessId,
            title = snapshot.ForegroundWindow,
            truncated = snapshot.Truncated,
            elements = snapshot.Elements.Select(element => new
            {
                element.Id,
                element.AutomationId,
                element.Name,
                element.ControlType,
                element.Enabled,
                element.Bounds,
                element.RuntimeId,
            }).ToArray(),
        };
        byte[] bytes = System.Text.Json.JsonSerializer.SerializeToUtf8Bytes(canonical, ProtocolJson.Options);
        return Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();
    }

    private static string WindowTitle(IntPtr hwnd)
    {
        int length = NativeMethods.GetWindowTextLength(hwnd);
        if (length > 8192) throw new InvalidOperationException("Foreground title is too large for a bounded snapshot");
        var builder = new StringBuilder(length + 1);
        NativeMethods.GetWindowText(hwnd, builder, builder.Capacity);
        return builder.ToString();
    }

    private static string Kind(string controlType) => controlType switch
    {
        "Edit" or "ComboBox" => "input",
        "CheckBox" or "RadioButton" or "ToggleButton" => "toggle",
        "Button" or "Hyperlink" or "MenuItem" or "TabItem" or "ListItem" or "TreeItem" => "button",
        _ => "card",
    };

    private static string Limit(string value, int length) =>
        value.Length <= length ? value : value[..length];
}
