using System.Text.Json;
using WellTaut.Blood;

internal static class AsyncCheck
{
    private static void CheckCommand(JsonElement response)
    {
        if (!response.GetProperty("ok").GetBoolean()) throw new InvalidOperationException(response.GetRawText());
    }

    public static async Task Run(Calculator engine)
    {
        using var session = engine.CreateSession();
        CheckCommand(session.Execute("""{"compile":{"schema":{"show":{"value":false},"name":{"value":"good","visibility":{"rule":"show == true","onHide":"preserve"}}}}}"""u8));
        session.SetAsyncValidation("name", true);
        var calls = 0;
        Task<IReadOnlyList<string>> Check(JsonElement value, CancellationToken token)
        {
            calls++;
            return Task.FromResult<IReadOnlyList<string>>(value.GetString() == "good" ? [] : ["bad"]);
        }

        var hidden = await session.ValidateAsync("name", JsonSerializer.SerializeToElement("bad"), Check);
        var hiddenCalls = calls;
        var initial = session.Execute("""{"asyncValidation":{"type":"inspect"}}"""u8);
        CheckCommand(session.Execute("""{"batch":[{"path":"show","value":true}]}"""u8));
        var exact = session.Execute("""{"validationStatus":["name"]}"""u8);
        var scoped = session.Execute("""{"validationStatus":{"scopes":[{"kind":"field","path":"name"}]}}"""u8);

        var held = new TaskCompletionSource<IReadOnlyList<string>>(TaskCreationOptions.RunContinuationsAsynchronously);
        var earlier = session.ValidateAsync("name", JsonSerializer.SerializeToElement("bad"), (_, _) => held.Task);
        var current = await session.ValidateAsync("name", JsonSerializer.SerializeToElement("good"), Check);
        held.SetResult(["stale"]);
        var late = await earlier;
        var final = session.Execute("""{"validationStatus":{"scopes":[{"kind":"field","path":"name"}]}}"""u8);

        using var cancel = new CancellationTokenSource();
        var abandoned = session.ValidateAsync("name", JsonSerializer.SerializeToElement("good"),
            async (_, token) => { await Task.Delay(Timeout.Infinite, token); return []; }, cancel.Token);
        cancel.Cancel();
        try
        {
            await abandoned;
            throw new InvalidOperationException("Cancellation was ignored.");
        }
        catch (OperationCanceledException) when (cancel.IsCancellationRequested) { }
        var cleared = session.Execute("""{"asyncValidation":{"type":"inspect"}}"""u8);

        Console.WriteLine(JsonSerializer.Serialize(new
        {
            hidden = hidden.Valid, hiddenCalls, calls, initial, cleared,
            exact = exact.GetProperty("status"), scoped = scoped.GetProperty("status"),
            current = current.Valid, late = late.Valid, final = final.GetProperty("status")
        }));
    }
}
