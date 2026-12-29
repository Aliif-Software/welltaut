using WellTaut.Blood;

if (args.Length < 2)
{
    Console.Error.WriteLine("Usage: Invoice <library> [--session] <request.json> ...");
    return 1;
}

using var engine = new Calculator(args[0]);
if (args[1] == "--extensions" && args.Length == 3)
{
    await ExtensionCheck.Run(engine, args[2]);
    return 0;
}
if (args[1] == "--functions")
{
    FunctionCheck.Run(engine);
    return 0;
}
if (args[1] == "--async")
{
    await AsyncCheck.Run(engine);
    return 0;
}
using var session = args[1] == "--session" ? engine.CreateSession() : null;
foreach (var file in args.Skip(session is null ? 1 : 2))
{
    var request = File.ReadAllBytes(file);
    var result = session is null ? engine.Calculate(request) : session.Execute(request);
    Console.WriteLine(result.GetRawText());
}
return 0;
