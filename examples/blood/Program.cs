using WellTaut.Blood;

using var engine = new Calculator(args[0]);
foreach (var file in args.Skip(1))
{
    var result = engine.Calculate(File.ReadAllBytes(file));
    Console.WriteLine(result.GetRawText());
}
