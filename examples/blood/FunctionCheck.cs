using System.Text.Json;
using WellTaut.Blood;

internal static class FunctionCheck
{
    public static void Run(Calculator engine)
    {
        using var session = engine.CreateSession();
        var inputs = new List<double>();
        var callbacks = new Dictionary<string, HostFunction>
        {
            ["TWICE"] = HostFunction.Exact(1, args =>
            {
                var n = args[0].GetDouble();
                inputs.Add(n);
                if (n == -1) throw new ArgumentException("Rejected input");
                if (n < 0) return FunctionAnswer.Failure("EVAL_INVALID_ARGUMENTS", "Expected nonnegative input");
                return FunctionAnswer.Value(n * 2);
            })
        };
        var initial = session.Execute("""
            {"compile":{"schema":{"n":{"value":3},"total":{"rule":"TWICE(TWICE(n)) + IF(false,TWICE(9),0)"}}}}
            """u8, callbacks);
        var preview = session.Execute("""{"preview":[{"path":"n","value":5}]}"""u8, callbacks);
        var rejected = false;
        try
        {
            session.Execute("""{"batch":[{"path":"n","value":-1}]}"""u8, callbacks);
        }
        catch (ArgumentException ex) when (ex.Message == "Rejected input")
        {
            rejected = true;
        }
        var unchanged = session.Execute("""{"read":null}"""u8);
        var diagnostic = session.Execute("""{"batch":[{"path":"n","value":-2}]}"""u8, callbacks);
        var changed = session.Execute("""{"batch":[{"path":"n","value":7}]}"""u8, callbacks);
        Console.WriteLine(JsonSerializer.Serialize(new { inputs, initial, preview, rejected, unchanged, diagnostic, changed }));
    }
}
