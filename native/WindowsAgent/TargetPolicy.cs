using System.Text.Json;

namespace Cuebolt.WindowsAgent;

internal sealed class TargetPolicy
{
    private readonly HashSet<string> allowed;

    private TargetPolicy(IEnumerable<string> targets)
    {
        allowed = new HashSet<string>(targets, StringComparer.Ordinal);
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
        return new TargetPolicy(values);
    }

    public bool IsAllowed(string targetId) => allowed.Contains(targetId);
}
