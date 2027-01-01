using WellTaut;

if (args.Length < 2)
{
    Console.Error.WriteLine("Usage: Invoice <library> [--session] <request.json> ...");
    return 1;
}

using var runtime = new WtRuntime(args[0]);
if (args[1] == "--extensions" && args.Length == 3)
{
    await ExtensionCheck.Run(runtime, args[2]);
    return 0;
}
if (args[1] == "--functions")
{
    FunctionCheck.Run(runtime);
    return 0;
}
if (args[1] == "--async")
{
    await AsyncCheck.Run(runtime);
    return 0;
}
using var session = args[1] == "--session" ? runtime.CreateSession() : null;
foreach (var file in args.Skip(session is null ? 1 : 2))
{
    var request = File.ReadAllBytes(file);
    var result = session is null ? runtime.Calculate(request) : session.Execute(request);
    Console.WriteLine(result.GetRawText());
}
return 0;
