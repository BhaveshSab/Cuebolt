using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Serialization;
using System.Windows;
using System.Windows.Automation;

namespace Cuebolt.WindowsAgent;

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

    public bool Overlaps(BoundsData other)
    {
        double left = Math.Max(Left, other.Left);
        double top = Math.Max(Top, other.Top);
        double right = Math.Min(Right, other.Right);
        double bottom = Math.Min(Bottom, other.Bottom);
        return right > left && bottom > top;
    }

    public double Area => Math.Max(0, Width) * Math.Max(0, Height);

    private static bool NearlyEqual(double left, double right) => Math.Abs(left - right) < 0.01;
}

internal sealed class ElementSnapshot
{
    /** Original UIA identity used by TargetPolicy; never sent to Gemini. */
    public required string Id { get; init; }
    public required string AutomationId { get; init; }
    public required string Name { get; init; }
    public required string Label { get; init; }
    public required string ControlType { get; init; }
    public required string Kind { get; init; }
    public string[] ControlPatterns { get; init; } = [];
    public int CompactId { get; set; }
    public bool Enabled { get; init; }
    public bool Offscreen { get; init; }
    public bool Focused { get; init; }
    public bool Modal { get; init; }
    public double CenterX { get; set; }
    public double CenterY { get; set; }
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
    public bool FullUiaTree { get; init; }
    public int VisitedCount { get; set; }
    public List<ElementSnapshot> Elements { get; } = [];
}

internal sealed class ClickResult
{
    public bool Acknowledged { get; init; } = true;
    public required string TargetId { get; init; }
    public required string SemanticHash { get; init; }
    public int X { get; init; }
    public int Y { get; init; }
    public double SnapshotMs { get; init; }
    public double ValidationMs { get; init; }
    public double SendInputMs { get; init; }
    public double TotalMs { get; init; }
    public long AcknowledgedAt { get; init; }
}

/// <summary>Bounded UI Automation snapshots and fail-closed native click commits.</summary>
internal sealed class AgentBridge(TargetPolicy policy)
{
    // Capture a bounded dense tree for local ranking; Gemini receives at most
    // 50 ranked elements later. Truncation still fails closed for native input.
    private const int MaxElements = 2048;
    private const int MaxVisited = 8192;
    private const int MaxQueue = 8192;
    private const int MaxDepth = 12;

    private readonly record struct SnapshotMetadata(
        string AutomationId,
        string Name,
        Rect Bounds,
        bool Enabled,
        bool Offscreen,
        string ControlType,
        bool Focused);

    private static readonly HashSet<string> InteractiveControlTypes = new(StringComparer.OrdinalIgnoreCase)
    {
        "Button", "Edit", "Hyperlink", "MenuItem", "TabItem", "CheckBox", "RadioButton",
        "ComboBox", "ListItem", "TreeItem", "Slider",
    };
    private static readonly HashSet<string> InteractivePatterns = new(StringComparer.OrdinalIgnoreCase)
    {
        "Invoke", "Toggle", "SelectionItem", "Value", "ExpandCollapse",
    };

    public SnapshotResult Snapshot(bool fullUiaTree = false)
    {
        fullUiaTree |= policy.FullUiaTree;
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
            FullUiaTree = fullUiaTree,
        };

        int virtualLeft = NativeMethods.GetSystemMetrics(NativeMethods.SmXVirtualScreen);
        int virtualTop = NativeMethods.GetSystemMetrics(NativeMethods.SmYVirtualScreen);
        int virtualWidth = NativeMethods.GetSystemMetrics(NativeMethods.SmCxVirtualScreen);
        int virtualHeight = NativeMethods.GetSystemMetrics(NativeMethods.SmCyVirtualScreen);
        if (virtualWidth <= 0 || virtualHeight <= 0)
            throw new InvalidOperationException("Invalid virtual desktop dimensions");

        // Refresh only the current element's metadata cache when it is dequeued.
        // This batches property reads without moving their observation earlier
        // into sibling enumeration. Full references remain available for live
        // pattern, runtime-id, ancestor-modal, hit-test, and final input fences.
        // The original bounded TreeWalker and queue limits are unchanged.
        CacheRequest cacheRequest = CreateSnapshotCacheRequest();
        bool validateCache = Environment.GetEnvironmentVariable("CUEBOLT_VALIDATE_UIA_CACHE") == "1";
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
                // GetUpdatedCache returns a new reference; existing references are
                // not mutated. Read at the same dequeue boundary as the old Current
                // property sequence rather than at initial child discovery.
                element = element.GetUpdatedCache(cacheRequest);
                SnapshotMetadata metadata = ReadMetadata(element, validateCache);
                string automationId = metadata.AutomationId;
                string name = metadata.Name;
                // An empty name: id is not a usable identity. Icon-only controls
                // with a real AutomationId remain available to the vision route.
                if (automationId.Length == 0 && name.Length == 0)
                {
                    if (depth < MaxDepth) EnqueueChildren(element, depth + 1, queue, result);
                    else if (TreeWalker.ControlViewWalker.GetFirstChild(element) is not null) result.Truncated = true;
                    continue;
                }
                string id = automationId.Length > 0 ? automationId : $"name:{name}";
                Rect bounds = metadata.Bounds;
                bool enabled = metadata.Enabled;
                bool offscreen = metadata.Offscreen;
                bool usableBounds = !bounds.IsEmpty && bounds.Width > 0 && bounds.Height > 0;
                string controlType = metadata.ControlType;
                string[] patterns = SupportedPatterns(element);
                bool interactive = IsInteractive(controlType, patterns);
                // Full-UIA mode exposes structural/disabled nodes for diagnosis;
                // it does not make them executable. Normal mode retains the
                // interactive, enabled, on-screen prompt candidate boundary.
                if (id.Length is > 0 and <= 128 && usableBounds &&
                    (fullUiaTree || (enabled && !offscreen && interactive)))
                {
                    result.Elements.Add(new ElementSnapshot
                    {
                        Id = id,
                        AutomationId = automationId,
                        Name = name,
                        Label = Limit(name, 256),
                        ControlType = controlType,
                        ControlPatterns = patterns,
                        Kind = Kind(controlType),
                        Enabled = enabled,
                        Offscreen = offscreen,
                        Focused = metadata.Focused,
                        Modal = IsModal(element),
                        CenterX = bounds.Left + bounds.Width / 2,
                        CenterY = bounds.Top + bounds.Height / 2,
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

        result.VisitedCount = visited;
        var deduplicated = Deduplicate(result.Elements);
        result.Elements.Clear();
        result.Elements.AddRange(deduplicated);
        for (int index = 0; index < result.Elements.Count; index++)
        {
            result.Elements[index].CompactId = index + 1;
            result.Elements[index].CenterX = result.Elements[index].Bounds.Left + result.Elements[index].Bounds.Width / 2;
            result.Elements[index].CenterY = result.Elements[index].Bounds.Top + result.Elements[index].Bounds.Height / 2;
        }
        result.SemanticHash = ComputeHash(result);
        return result;
    }

    public CaptureResult CaptureJpeg() => ScreenCapture.CaptureForeground();

    public ClickResult Click(string targetId, string expectedHash, string? compactId = null, bool fullUiaTree = false)
    {
        var totalTimer = Stopwatch.StartNew();
        if (!policy.IsAllowed(targetId)) throw new UnauthorizedAccessException("Target is not in the native allowlist");
        if (expectedHash.Length != 64) throw new StaleCommandException("A current semantic hash is required before input");
        byte[] expected;
        try { expected = Convert.FromHexString(expectedHash); }
        catch (FormatException) { throw new StaleCommandException("Semantic hash is not valid hex"); }

        var snapshotTimer = Stopwatch.StartNew();
        SnapshotResult fresh = Snapshot(fullUiaTree);
        snapshotTimer.Stop();
        var validationTimer = Stopwatch.StartNew();
        if (fresh.Truncated) throw new StaleCommandException("Refusing input from an incomplete or unstable UI snapshot");
        if (!CryptographicOperations.FixedTimeEquals(expected, Convert.FromHexString(fresh.SemanticHash)))
            throw new StaleCommandException("Stale click rejected: foreground UI semantic hash changed");

        List<ElementSnapshot> matches = fresh.Elements.Where(element =>
            element.Id == targetId &&
            (string.IsNullOrEmpty(compactId) || element.CompactId.ToString() == compactId)).ToList();
        if (matches.Count != 1 || fresh.Elements.Count(element => element.Id == targetId) != 1)
            throw new StaleCommandException(matches.Count == 0 ? "Target disappeared or compact mapping changed before input" : "Target id is ambiguous before input");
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
            if (!IsSelfOrAncestor(hit, element) && !IsOpaqueAncestorHit(hit, element, target, fresh, x, y))
                throw new StaleCommandException("Hit test does not resolve to the allowed target or its child");

            // Last synchronous fence immediately before SendInput. No await occurs in this process.
            if (!target.Bounds.NearlyEquals(element.Current.BoundingRectangle) ||
                !element.Current.IsEnabled || element.Current.IsOffscreen ||
                NativeMethods.GetForegroundWindow().ToInt64().ToString() != fresh.ForegroundHwnd)
                throw new StaleCommandException("Final pre-input fence failed");

            validationTimer.Stop();
            var sendInputTimer = Stopwatch.StartNew();
            NativeInput.Click(x, y);
            sendInputTimer.Stop();
            totalTimer.Stop();
            return new ClickResult
            {
                TargetId = targetId,
                SemanticHash = fresh.SemanticHash,
                X = x,
                Y = y,
                SnapshotMs = snapshotTimer.Elapsed.TotalMilliseconds,
                ValidationMs = validationTimer.Elapsed.TotalMilliseconds,
                SendInputMs = sendInputTimer.Elapsed.TotalMilliseconds,
                TotalMs = totalTimer.Elapsed.TotalMilliseconds,
                AcknowledgedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
            };
        }
        catch (ElementNotAvailableException error)
        {
            throw new StaleCommandException($"Target vanished before input: {error.Message}");
        }
    }

    private static CacheRequest CreateSnapshotCacheRequest()
    {
        var request = new CacheRequest
        {
            // Element scope refreshes only this element, never its descendants.
            TreeScope = TreeScope.Element,
            TreeFilter = Automation.ControlViewCondition,
            AutomationElementMode = AutomationElementMode.Full,
        };
        request.Add(AutomationElement.AutomationIdProperty);
        request.Add(AutomationElement.NameProperty);
        request.Add(AutomationElement.BoundingRectangleProperty);
        request.Add(AutomationElement.IsEnabledProperty);
        request.Add(AutomationElement.IsOffscreenProperty);
        request.Add(AutomationElement.ControlTypeProperty);
        request.Add(AutomationElement.HasKeyboardFocusProperty);
        return request;
    }

    private static SnapshotMetadata ReadMetadata(AutomationElement element, bool validateCache)
    {
        SnapshotMetadata cached = Metadata(element.Cached);
        if (!validateCache) return cached;

        // Opt-in on-device equivalence check. A changing live tree or a provider
        // that does not honor the cache request aborts this diagnostic snapshot;
        // production never silently substitutes one clock's values for another.
        SnapshotMetadata current = Metadata(element.Current);
        if (cached != current)
            throw new InvalidOperationException("UI Automation cached/live metadata equivalence check failed");
        return cached;
    }

    private static SnapshotMetadata Metadata(AutomationElement.AutomationElementInformation values) => new(
        values.AutomationId ?? "",
        values.Name ?? "",
        values.BoundingRectangle,
        values.IsEnabled,
        values.IsOffscreen,
        values.ControlType.ProgrammaticName,
        values.HasKeyboardFocus);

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

    private static bool IsAncestorOf(AutomationElement ancestor, AutomationElement target)
    {
        int[] ancestorId = ancestor.GetRuntimeId();
        AutomationElement? current = target;
        for (int depth = 0; current is not null && depth < 32; depth++)
        {
            if (current.GetRuntimeId().AsSpan().SequenceEqual(ancestorId)) return true;
            current = TreeWalker.ControlViewWalker.GetParent(current);
        }
        return false;
    }

    /// <summary>
    /// Some providers (notably WinUI 3 / XAML islands) answer FromPoint with an
    /// opaque content container that is an ancestor of the target instead of the
    /// leaf control. Accept that only when the container covers the target and
    /// the fresh snapshot proves the target (or one of its descendants) is the
    /// unique smallest interactive element at the click point; any overlay the
    /// provider does enumerate still fails closed, as does a tie.
    /// </summary>
    private static bool IsOpaqueAncestorHit(AutomationElement? hit, AutomationElement element, ElementSnapshot target, SnapshotResult fresh, int x, int y)
    {
        if (hit is null) return false;
        try
        {
            if (hit.Current.IsOffscreen) return false;
            Rect hitBounds = hit.Current.BoundingRectangle;
            if (hitBounds.IsEmpty || hitBounds.Width <= 0 || hitBounds.Height <= 0) return false;
            if (hitBounds.Left > target.Bounds.Left + 0.5 || hitBounds.Top > target.Bounds.Top + 0.5 ||
                hitBounds.Right < target.Bounds.Right - 0.5 || hitBounds.Bottom < target.Bounds.Bottom - 0.5) return false;
            if (!IsAncestorOf(hit, element)) return false;

            ElementSnapshot? deepest = null;
            int ties = 0;
            foreach (ElementSnapshot candidate in fresh.Elements)
            {
                BoundsData bounds = candidate.Bounds;
                if (x < bounds.Left || x > bounds.Right || y < bounds.Top || y > bounds.Bottom) continue;
                double area = bounds.Area;
                if (deepest is null || area < deepest.Bounds.Area - 0.01)
                {
                    deepest = candidate;
                    ties = 1;
                }
                else if (Math.Abs(area - deepest.Bounds.Area) <= 0.01)
                {
                    ties++;
                }
            }
            if (deepest is null || ties != 1) return false;
            if (deepest.Id == target.Id && deepest.CompactId == target.CompactId) return true;
            return deepest.Element is not null && IsSelfOrAncestor(deepest.Element, element);
        }
        catch (ElementNotAvailableException) { return false; }
        catch (ArgumentException) { return false; }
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
                element.CompactId,
                element.AutomationId,
                element.Name,
                element.ControlType,
                element.ControlPatterns,
                element.Enabled,
                element.Offscreen,
                element.Focused,
                element.Modal,
                element.Bounds,
                element.RuntimeId,
            }).ToArray(),
        };
        byte[] bytes = System.Text.Json.JsonSerializer.SerializeToUtf8Bytes(canonical, ProtocolJson.Options);
        return Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();
    }

    private static string[] SupportedPatterns(AutomationElement element)
    {
        return element.GetSupportedPatterns()
            .Select(pattern => pattern.ProgrammaticName)
            .Where(name => !string.IsNullOrWhiteSpace(name))
            .Select(MetadataName)
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .OrderBy(name => name, StringComparer.Ordinal)
            .Take(32)
            .ToArray();
    }

    private static string MetadataName(string value)
    {
        string name = value.Trim();
        const string namespacePrefix = "System.Windows.Automation.";
        if (name.StartsWith(namespacePrefix, StringComparison.OrdinalIgnoreCase))
            name = name[namespacePrefix.Length..];
        const string controlTypePrefix = "ControlType.";
        if (name.StartsWith(controlTypePrefix, StringComparison.OrdinalIgnoreCase))
            name = name[controlTypePrefix.Length..];
        const string suffix = "Pattern";
        if (name.EndsWith(suffix, StringComparison.OrdinalIgnoreCase)) name = name[..^suffix.Length];
        return name;
    }

    private static bool IsInteractive(string controlType, IEnumerable<string> patterns) =>
        InteractiveControlTypes.Contains(MetadataName(controlType)) || patterns.Any(pattern => InteractivePatterns.Contains(MetadataName(pattern)));

    private static bool IsModal(AutomationElement element)
    {
        AutomationElement? current = element;
        for (int depth = 0; current is not null && depth < 32; depth++)
        {
            try
            {
                if (current.GetCurrentPattern(WindowPattern.Pattern) is WindowPattern window && window.Current.IsModal)
                    return true;
                current = TreeWalker.ControlViewWalker.GetParent(current);
            }
            catch (InvalidOperationException) { return false; }
            catch (ArgumentException) { return false; }
            catch (ElementNotAvailableException) { throw; }
        }
        return false;
    }

    private List<ElementSnapshot> Deduplicate(IEnumerable<ElementSnapshot> elements)
    {
        var result = new List<ElementSnapshot>();
        var byLabel = new Dictionary<string, List<int>>(StringComparer.OrdinalIgnoreCase);
        foreach (ElementSnapshot candidate in elements)
        {
            string label = candidate.Label.Trim();
            if (label.Length == 0)
            {
                result.Add(candidate);
                continue;
            }
            if (!byLabel.TryGetValue(label, out List<int>? indexes))
            {
                indexes = [];
                byLabel[label] = indexes;
            }
            int duplicate = -1;
            foreach (int index in indexes)
            {
                if (!result[index].Bounds.Overlaps(candidate.Bounds)) continue;
                duplicate = index;
                break;
            }
            if (duplicate >= 0)
            {
                ElementSnapshot current = result[duplicate];
                // Never let overlap deduplication erase a distinct exact
                // allowlisted identity in favor of another UIA node.
                bool preserveDistinctAllowlisted = current.Id != candidate.Id &&
                    (policy.IsAllowed(current.Id) || policy.IsAllowed(candidate.Id));
                if (preserveDistinctAllowlisted)
                {
                    indexes.Add(result.Count);
                    result.Add(candidate);
                    continue;
                }
                if (PreferredDuplicate(candidate, current)) result[duplicate] = candidate;
                continue;
            }
            indexes.Add(result.Count);
            result.Add(candidate);
        }
        return result;
    }

    private static bool PreferredDuplicate(ElementSnapshot candidate, ElementSnapshot current)
    {
        int candidateFocus = (candidate.Focused ? 1 : 0) + (candidate.Modal ? 1 : 0);
        int currentFocus = (current.Focused ? 1 : 0) + (current.Modal ? 1 : 0);
        if (candidateFocus != currentFocus) return candidateFocus > currentFocus;
        if (candidate.ControlPatterns.Length != current.ControlPatterns.Length)
            return candidate.ControlPatterns.Length > current.ControlPatterns.Length;
        return candidate.Bounds.Area < current.Bounds.Area;
    }

    private static string WindowTitle(IntPtr hwnd)
    {
        int length = NativeMethods.GetWindowTextLength(hwnd);
        if (length > 8192) throw new InvalidOperationException("Foreground title is too large for a bounded snapshot");
        var builder = new StringBuilder(length + 1);
        NativeMethods.GetWindowText(hwnd, builder, builder.Capacity);
        return builder.ToString();
    }

    private static string Kind(string controlType) => MetadataName(controlType).ToLowerInvariant() switch
    {
        "edit" or "combobox" => "input",
        "checkbox" or "radiobutton" or "togglebutton" => "toggle",
        "button" => "button",
        "hyperlink" => "hyperlink",
        "menuitem" => "menu",
        "tabitem" => "tab",
        "listitem" => "list",
        "treeitem" => "tree",
        "slider" => "slider",
        _ => "card",
    };

    private static string Limit(string value, int length) =>
        value.Length <= length ? value : value[..length];
}
