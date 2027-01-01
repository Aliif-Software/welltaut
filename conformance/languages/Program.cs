using System.Diagnostics;
using System.Globalization;
using System.Text.Json;
using WellTaut;

static void SampleMemory()
{
    Console.WriteLine("ready");
    if (Console.ReadLine() is null) throw new EndOfStreamException();
}

if (args[0] == "graph")
{
    var fields = JsonSerializer.Deserialize<JsonElement>(File.ReadAllBytes(args[1]));
    var pairs = fields.EnumerateObject().Count() / 2;
    using var engine = new WtEngine();
    void Edits(int start, int stop)
    {
        for (int i = start; i < stop; i++)
        {
            var index = i % pairs;
            var changes = engine.SetValue($"in_{index}", 500 + i).Changes;
            if (changes.GetProperty($"out_{index}").GetDouble() != 1001 + 2 * i)
                throw new InvalidOperationException("Bad graph edit");
        }
    }

    var stopwatch = Stopwatch.StartNew();
    engine.Compile(fields);
    var compiled = stopwatch.Elapsed.TotalMilliseconds;
    Edits(0, 100);
    var edited = stopwatch.Elapsed.TotalMilliseconds;
    SampleMemory();
    stopwatch.Restart();
    Edits(100, 1100);
    var warm = stopwatch.Elapsed.TotalMilliseconds;
    if (fields.GetProperty("in_0").GetProperty("value").GetDouble() != 0 ||
        engine.View.GetValue($"out_{1099 % pairs}").GetDouble() != 3199)
        throw new InvalidOperationException("Bad final value");
    Console.WriteLine(string.Create(CultureInfo.InvariantCulture, $"{compiled} {edited - compiled} {warm}"));
    return;
}

var schema = JsonSerializer.Deserialize<JsonElement>(args[0]);
var totals = JsonSerializer.Deserialize<JsonElement>(args[1]);

void Check(JsonElement total, int qty)
{
    var expected = totals[qty - 2];
    bool correct = expected.ValueKind == JsonValueKind.String
        ? total.GetString() == expected.GetString()
        : total.GetDouble() == expected.GetDouble();
    if (!correct) throw new InvalidOperationException($"Unexpected total {total}");
}

void Invoice()
{
    using var engine = new WtEngine();
    engine.Compile(schema);
    Check(engine.ExportState().GetProperty("values").GetProperty("total"), 3);
}

void Edit(WtEngine engine, int i)
{
    var qty = 2 + i % 2;
    Check(engine.SetValue("qty", qty).Changes.GetProperty("total"), qty);
}

Invoice();
SampleMemory();
var timer = Stopwatch.StartNew();
for (int i = 0; i < 100; i++) Invoice();
var repeat = timer.Elapsed.TotalMilliseconds;

using var live = new WtEngine();
live.Compile(schema);
for (int i = 0; i < 100; i++) Edit(live, i);
timer.Restart();
for (int i = 0; i < 1000; i++) Edit(live, i);
var edits = timer.Elapsed.TotalMilliseconds;
Console.WriteLine(string.Create(CultureInfo.InvariantCulture, $"{repeat} {edits}"));
