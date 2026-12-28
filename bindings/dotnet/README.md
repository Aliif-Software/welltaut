# WellTaut.Blood

This .NET 9 package calls the WellTaut native calculation library. Use the matching `welltaut.native` for the operating system and architecture of your process. Supply its path when constructing the calculator. The native library ships separately in the SDK.

```cs
using WellTaut.Blood;

using var calculator = new Calculator("welltaut.native");
using var session = calculator.CreateSession();
var compiled = session.Execute("""
    {"compile":{"inputs":{"qty":2,"price":5},"rules":{"total":"qty * price"}}}
    """u8);
if (!compiled.GetProperty("ok").GetBoolean())
    throw new InvalidOperationException(compiled.GetRawText());
var result = session.Execute("""{"batch":[{"path":"qty","value":4}]}"""u8);
Console.WriteLine(result.GetProperty("values").GetProperty("total")); // 20
```

For independent requests, use `Calculator.Calculate` with the calculation object directly. Both entry points take UTF-8 JSON and return a detached `JsonElement`. Check `ok` before accessing the result. A successful calculation can still contain field errors.

A calculator serializes access to its native library. Keep each session under one logical owner. Dispose sessions and the calculator when done. The SDK includes callback and asynchronous validation examples in `examples/blood`.
