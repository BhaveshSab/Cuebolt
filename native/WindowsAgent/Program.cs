using System.Diagnostics;
using System.IO;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Cuebolt.WindowsAgent;

namespace Cuebolt.WindowsAgent;

internal static class Program
{
    private const int MaxRequestBytes = 32 * 1024;

    public static async Task<int> Main(string[] args)
    {
        TargetPolicy policy;
        try
        {
            policy = TargetPolicy.Parse(args);
        }
        catch (Exception error)
        {
            Console.Error.WriteLine($"Startup rejected: {error.Message}");
            return 2;
        }

        var bridge = new AgentBridge(policy);
        using Stream input = Console.OpenStandardInput();
        using Stream output = Console.OpenStandardOutput();
        using var reader = new StreamReader(input, Encoding.UTF8, false, 1024, leaveOpen: true);
        using var writer = new StreamWriter(output, new UTF8Encoding(false), 1024, leaveOpen: true)
        {
            AutoFlush = true,
            NewLine = "\n",
        };

        while (true)
        {
            string? line = await reader.ReadLineAsync();
            if (line is null) break;

            // ReadLineAsync can include idle time since the previous request. The
            // host's submittedAt is therefore the start boundary for delivery;
            // this timestamp is the helper-side end boundary, not a queue duration
            // measured from the previous response.
            long requestReceivedAt = UtcNow();
            var dispatchTimer = Stopwatch.StartNew();
            string id = "";
            bool clickCompleted = false;
            JsonObject response;

            if (Encoding.UTF8.GetByteCount(line) > MaxRequestBytes)
            {
                response = new JsonObject
                {
                    ["id"] = "",
                    ["ok"] = false,
                    ["error"] = "Request exceeds 32 KiB",
                };
            }
            else
            {
                try
                {
                    using JsonDocument document = JsonDocument.Parse(line);
                    JsonElement root = document.RootElement;
                    if (root.ValueKind != JsonValueKind.Object) throw new JsonException("Request must be an object");
                    id = root.TryGetProperty("id", out JsonElement idValue) && idValue.ValueKind == JsonValueKind.String
                        ? idValue.GetString() ?? ""
                        : "";
                    if (id.Length is 0 or > 128) throw new JsonException("Request id must be 1–128 characters");
                    string type = root.TryGetProperty("type", out JsonElement typeValue) && typeValue.ValueKind == JsonValueKind.String
                        ? typeValue.GetString() ?? ""
                        : "";

                    response = new JsonObject { ["id"] = id, ["ok"] = true };
                    switch (type)
                    {
                        case "ping":
                            response["protocol"] = 1;
                            break;
                        case "snapshot":
                            Add(response, bridge.Snapshot(OptionalBoolean(root, "fullUia") ?? false));
                            break;
                        case "capture":
                            Add(response, bridge.CaptureJpeg());
                            break;
                        case "click":
                            string targetId = RequiredString(root, "targetId");
                            string expectedHash = RequiredString(root, "expectedHash");
                            string? compactId = OptionalString(root, "compactId");
                            Add(response, bridge.Click(targetId, expectedHash, compactId, OptionalBoolean(root, "fullUia") ?? false));
                            clickCompleted = true;
                            break;
                        default:
                            response["ok"] = false;
                            response["error"] = "Unknown request type";
                            break;
                    }
                }
                catch (Exception error)
                {
                    clickCompleted = false;
                    response = new JsonObject
                    {
                        ["id"] = id,
                        ["ok"] = false,
                        ["error"] = Limit(error.Message, 500),
                        ["stale"] = error is StaleCommandException,
                    };
                }
            }

            dispatchTimer.Stop();
            response["requestReceivedAt"] = requestReceivedAt;
            // Parse/dispatch only. JSON serialization and WriteAsync happen after
            // responseSentAt and are deliberately part of the host-observed
            // response residual rather than being mislabeled as dispatch work.
            response["dispatchMs"] = dispatchTimer.Elapsed.TotalMilliseconds;
            long responseSentAt = UtcNow();
            response["responseSentAt"] = responseSentAt;
            if (clickCompleted)
            {
                // Immediate pre-WriteAsync diagnostic; not flush completion or
                // host receipt. The host records those as separate boundaries.
                response["ackSentAt"] = responseSentAt;
            }
            await WriteAsync(writer, response);
        }
        return 0;
    }

    private static long UtcNow() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    private static string RequiredString(JsonElement root, string name)
    {
        if (!root.TryGetProperty(name, out JsonElement value) || value.ValueKind != JsonValueKind.String)
            throw new JsonException($"{name} must be a string");
        return value.GetString() ?? "";
    }

    private static string? OptionalString(JsonElement root, string name)
    {
        if (!root.TryGetProperty(name, out JsonElement value) || value.ValueKind == JsonValueKind.Null) return null;
        if (value.ValueKind != JsonValueKind.String) throw new JsonException($"{name} must be a string");
        return value.GetString() ?? "";
    }

    private static bool? OptionalBoolean(JsonElement root, string name)
    {
        if (!root.TryGetProperty(name, out JsonElement value) || value.ValueKind == JsonValueKind.Null) return null;
        if (value.ValueKind is JsonValueKind.True or JsonValueKind.False) return value.GetBoolean();
        throw new JsonException($"{name} must be a boolean");
    }

    private static void Add(JsonObject response, object payload)
    {
        JsonObject? values = JsonSerializer.SerializeToNode(payload, ProtocolJson.Options) as JsonObject;
        if (values is null) throw new JsonException("Could not serialize native response");
        foreach ((string key, JsonNode? value) in values) response[key] = value?.DeepClone();
    }

    private static async Task WriteAsync(StreamWriter writer, JsonObject response) =>
        await writer.WriteLineAsync(response.ToJsonString(ProtocolJson.Options));

    private static string Limit(string value, int length) => value.Length <= length ? value : value[..length];
}
