using System.Text.Json;

namespace Cuebolt.WindowsAgent;

internal sealed class TargetPolicy
{
    private readonly HashSet<string> allowed;

    public bool FullUiaTree { get; }

    private TargetPolicy(IEnumerable<string> targets, bool fullUiaTree)
    {
        allowed = new HashSet<string>(targets, StringComparer.Ordinal);
        FullUiaTree = fullUiaTree;
    }

    public static TargetPolicy Parse(string[] args)
    {
        int index = Array.IndexOf(args, "--allowed-targets");
        if (index < 0 || index + 1 >= args.Length)
            throw new ArgumentException("Required argument missing: --allowed-targets <JSON array>");
        string[]? values = JsonSerializer.Deserialize<string[]>(args[index + 1]);
        if (values is null || values.Length == 0 || values.Length > 64)
            throw new ArgumentException("Allowlist must contain between 1 and 64 exact target ids");
        if (values.Any(value => string.IsNullOrWhiteSpace(value) || value.Length > 128 || value.Any(char.IsControl)))
            throw new ArgumentException("Every allowlist target must be 1–128 printable characters");
        if (values.Distinct(StringComparer.Ordinal).Count() != values.Length)
            throw new ArgumentException("Allowlist target ids must be unique");
        bool fullUiaTree = Array.IndexOf(args, "--full-uia") >= 0 || Array.IndexOf(args, "--full-uia-tree") >= 0;
        return new TargetPolicy(values, fullUiaTree);
    }

    public bool IsAllowed(string targetId) => allowed.Contains(targetId);
}
