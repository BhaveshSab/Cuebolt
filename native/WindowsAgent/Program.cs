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

        while (await reader.ReadLineAsync() is { } line)
        {
            if (Encoding.UTF8.GetByteCount(line) > MaxRequestBytes)
            {
                await WriteAsync(writer, new JsonObject
                {
                    ["id"] = "",
                    ["ok"] = false,
                    ["error"] = "Request exceeds 32 KiB",
                });
                continue;
            }

            string id = "";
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

                JsonObject response = new() { ["id"] = id, ["ok"] = true };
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
                        // Helper diagnostic immediately before WriteAsync. This is
                        // not flush completion or host receipt; the host records
                        // nativeCallReturnAt and executorAckAt at those later boundaries.
                        response["ackSentAt"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                        break;
                    default:
                        response["ok"] = false;
                        response["error"] = "Unknown request type";
                        break;
                }
                await WriteAsync(writer, response);
            }
            catch (Exception error)
            {
                await WriteAsync(writer, new JsonObject
                {
                    ["id"] = id,
                    ["ok"] = false,
                    ["error"] = Limit(error.Message, 500),
                    ["stale"] = error is StaleCommandException,
                });
            }
        }
        return 0;
    }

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
