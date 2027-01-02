using System.Text.Json;
using WellTaut;

internal static class ExtensionCheck
{
    private sealed class Pricing : IWtPlugin
    {
        public List<string> Order { get; } = [];
        public List<string> Lifecycle { get; } = [];

        public void Init(IReadOnlyEngineView view) => Lifecycle.Add("init");
        public void OnCompile(JsonElement schema, IReadOnlyEngineView view) => Lifecycle.Add("compile");
        public void AfterTransaction(ChangeSet change, IReadOnlyEngineView view) => Lifecycle.Add("commit");
        public void OnDestroy() => Lifecycle.Add("destroy");

        public IEnumerable<EngineCommand> DeriveCommands(EngineCommand command, IReadOnlyEngineView view)
        {
            Order.Add(command.Path);
            if (command.Path == "qty")
            {
                // A write to a computed field deliberately tests atomic rejection.
                if (command.Payload.GetDouble() < 0) return [EngineCommand.SetValue("total", 0)];
                return [
                    EngineCommand.SetValue("fee", view.GetValue("line").GetDouble() + 1),
                    EngineCommand.SetValue("tax", 3)
                ];
            }
            if (command.Path == "fee") return [EngineCommand.SetValue("discount", 1)];
            return [];
        }
    }

    public static async Task Run(WtRuntime runtime, string schemaFile)
    {
        var plugin = new Pricing();
        var events = new List<double>();
        var checks = new List<string>();
        var result = new Dictionary<string, object>
        {
            ["events"] = events, ["checks"] = checks, ["lifecycle"] = plugin.Lifecycle
        };

        using (var engine = new WtEngine(runtime))
        {
            engine.RegisterFunction("TWICE", HostFunction.Exact(1, args => FunctionAnswer.Value(2 * args[0].GetDouble())));
            engine.RegisterValidator("underLimit", (value, _) => value.GetDouble() <= 3);
            engine.RegisterAsyncValidator("code", (value, _, _) =>
            {
                checks.Add(value.GetString()!);
                return Task.FromResult<IReadOnlyList<string>>(value.GetString() == "taken" ? ["In use"] : []);
            });
            engine.RegisterPlugin(plugin);
            engine.Compile(JsonSerializer.Deserialize<JsonElement>(File.ReadAllBytes(schemaFile)));
            result["initial"] = engine.View.GetValue("total");

            using (engine.Subscribe(change => events.Add(change.Changes.GetProperty("total").GetDouble())))
            {
                result["preview"] = engine.Preview([EngineCommand.SetValue("qty", 5)]).Changes.GetProperty("total");
                result["afterPreview"] = engine.View.GetValue("total");
                plugin.Order.Clear();
                result["committed"] = engine.SetValue("qty", 4).Changes.GetProperty("total");
                result["order"] = plugin.Order.ToArray();
                try { engine.SetValue("qty", -1); }
                catch (WellTautException error) { result["rejected"] = error.Code; }
                result["afterFailure"] = engine.View.GetValue("total");
            }

            result["localValid"] = engine.Validate("qty").Valid;
            result["undo"] = engine.Undo().Changes.GetProperty("total");
            result["redo"] = engine.Redo().Changes.GetProperty("total");
            await engine.ValidateAsync("code", "taken");
            result["hiddenCalls"] = checks.Count;
            engine.SetValue("show", true);
            result["remoteValid"] = (await engine.ValidateAsync("code", "taken")).Valid;
            var advance = new StateTransition(new Dictionary<string, string> { ["count"] = "next" });
            var step = advance with { Condition = "can" };
            result["trial"] = engine.PreviewTransition(step)!.Changes.GetProperty("count");
            result["step"] = engine.Transition(step)!.Changes.GetProperty("count");
            result["stopped"] = engine.Repeat(step, 4);
            try { engine.Repeat(advance, 4); }
            catch (TransitionRepeatException error) { result["completed"] = error.ExecutedCount; }
            try
            {
                engine.Transition(new StateTransition(new Dictionary<string, string> { ["qty"] = "line" }));
                throw new InvalidOperationException("Expected staged validation to reject the quantity");
            }
            catch (WellTautException error) when (error.Code == "WT_INVALID_COMMAND") { }
            result["count"] = engine.View.GetValue("count");
            result["quantity"] = engine.View.GetValue("qty");
        }
        Console.WriteLine(JsonSerializer.Serialize(result));
    }
}
