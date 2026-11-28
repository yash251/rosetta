// A wall tile. Reads the demo flags through Rosetta with the stock OpenFeature
// .NET SDK and the community OFREP provider, and tells the wall what it got.
// There is no Flagsmith SDK here, and nothing Flagsmith-specific but the API key.

using System.Text;
using System.Text.Json.Nodes;
using OpenFeature;
using OpenFeature.Constant;
using OpenFeature.Model;
using OpenFeature.Providers.Ofrep;
using OpenFeature.Providers.Ofrep.Configuration;

string Env(string name, string fallback) =>
    Environment.GetEnvironmentVariable(name) is { Length: > 0 } value ? value : fallback;

var rosettaUrl = Env("ROSETTA_URL", "http://localhost:8080").TrimEnd('/');
var wallUrl = Env("WALL_URL", "http://localhost:3000").TrimEnd('/');
var environmentKey = Env("FLAGSMITH_ENVIRONMENT_KEY", "rosetta-demo-key");
var intervalMs = 2000;
if (int.TryParse(Env("INTERVAL_MS", "2000"), out var parsed) && parsed > 0)
    intervalMs = parsed;
else
    Console.Error.WriteLine($"INTERVAL_MS must be a positive whole number, not \"{Env("INTERVAL_MS", "2000")}\"; using 2000");

const string Language = ".NET";
var context = EvaluationContext.Builder().SetTargetingKey("wall-dotnet").Build();

await Api.Instance.SetProviderAsync(new OfrepProvider(new OfrepOptions(rosettaUrl)
{
    Headers = new Dictionary<string, string> { ["X-API-Key"] = environmentKey },
}));
var client = Api.Instance.GetClient();
using var http = new HttpClient { Timeout = TimeSpan.FromSeconds(5) };

/// Waits for one evaluation, and says so on stderr if it fell back to the code default.
async Task<T> Read<T>(Task<FlagEvaluationDetails<T>> pending)
{
    var details = await pending;
    if (details.ErrorType != ErrorType.None)
        Console.Error.WriteLine($"{details.FlagKey} fell back to its code default: {details.ErrorType} {details.ErrorMessage}");
    return details.Value;
}

/// An OpenFeature value as plain JSON, so the banner reaches the wall as an object.
JsonNode? ToJson(Value value) => value switch
{
    { IsStructure: true } => new JsonObject(value.AsStructure!.Select(pair => KeyValuePair.Create(pair.Key, ToJson(pair.Value)))),
    { IsList: true } => new JsonArray(value.AsList!.Select(ToJson).ToArray()),
    { IsString: true } => value.AsString,
    { IsBoolean: true } => value.AsBoolean,
    // Whole numbers are written without a decimal point, as they were configured.
    { IsNumber: true } when value.AsDouble is { } number => number == Math.Floor(number) ? JsonValue.Create((long)number) : JsonValue.Create(number),
    _ => null,
};

/// Each flag is read as its own type, with the default this program would use without it.
async Task<JsonObject> ReadFlags()
{
    var bannerDefault = new Value(Structure.Builder().Set("text", "(code default)").Build());
    return new JsonObject
    {
        ["party_mode"] = await Read(client.GetBooleanDetailsAsync("party_mode", false, context)),
        ["headline"] = await Read(client.GetStringDetailsAsync("headline", "(code default)", context)),
        ["accent_colour"] = await Read(client.GetStringDetailsAsync("accent_colour", "#3a3f4b", context)),
        ["pulse_seconds"] = await Read(client.GetIntegerDetailsAsync("pulse_seconds", 0, context)),
        ["banner"] = ToJson(await Read(client.GetObjectDetailsAsync("banner", bannerDefault, context))),
    };
}

async Task Tick()
{
    try
    {
        var tile = new JsonObject
        {
            ["id"] = "dotnet",
            ["language"] = Language,
            ["sdk"] = "OpenFeature",
            ["provider"] = "OpenFeature.Providers.Ofrep",
            ["flags"] = await ReadFlags(),
        };
        // A byte array body is sent with a Content-Length, never chunked.
        using var body = new ByteArrayContent(Encoding.UTF8.GetBytes(tile.ToJsonString()));
        body.Headers.ContentType = new("application/json");
        using var response = await http.PostAsync($"{wallUrl}/api/report", body);
        if (!response.IsSuccessStatusCode)
            Console.Error.WriteLine($"The wall answered {(int)response.StatusCode}: {await response.Content.ReadAsStringAsync()}");
    }
    catch (Exception error)
    {
        Console.Error.WriteLine($"Could not report to the wall: {error.Message}");
    }
}

Console.WriteLine($"{Language} tile: reading flags from {rosettaUrl} every {intervalMs}ms");
for (;;)
{
    await Tick();
    await Task.Delay(intervalMs);
}
