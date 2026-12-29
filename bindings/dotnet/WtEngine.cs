using System.Diagnostics;
using System.Text.Json;

namespace WellTaut.Blood;

public sealed unsafe partial class Calculator
{
    /// <summary>Keep the calculator alive until its engines have been disposed.</summary>
    public WtEngine CreateEngine(Action<Exception>? onError = null) => new(CreateSession(), onError);
}

/// <summary>A single logical owner serializes commands. Remote validation releases the gate during I/O.</summary>
public sealed partial class WtEngine : IFunctionRegistry, IValidatorRegistry, IDisposable
{
    private readonly object gate = new();
    private readonly Session session;
    private Action<Exception>? onError;
    private readonly Dictionary<string, HostFunction> functions = new(StringComparer.Ordinal);
    private readonly List<IWtPlugin> plugins = [];
    private readonly Dictionary<Subscription, Action<ChangeSet>> listeners = [];
    private bool active;
    private bool staged;
    private bool executing;
    private bool disposed;

    internal WtEngine(Session session, Action<Exception>? onError)
    {
        this.session = session;
        this.onError = onError;
        View = new EngineView(this);
    }

    public IReadOnlyEngineView View { get; }
    public ulong Revision { get; private set; }

    private T Operation<T>(Func<T> operation)
    {
        lock (gate)
        {
            ObjectDisposedException.ThrowIf(disposed, this);
            if (active) throw new WellTautException("REENTRANT_TRANSACTION");
            active = true;
            try { return operation(); }
            finally { active = false; }
        }
    }

    private void Operation(Action operation) => Operation(() => { operation(); return true; });

    private JsonElement Request(object command, bool evaluate = true)
    {
        if (executing) throw new WellTautException("REENTRANT_TRANSACTION");
        executing = true;
        try
        {
            var json = JsonSerializer.SerializeToUtf8Bytes(command, Calculator.ProtocolJson);
            var reply = evaluate ? session.Execute(json, functions) : session.Execute(json);
            if (reply.GetProperty("ok").GetBoolean()) return reply;
            throw new WellTautException(reply.GetProperty("code").GetString()!,
                reply.TryGetProperty("path", out var path) ? path.GetString() ?? "" : "",
                reply.TryGetProperty("message", out var message) ? message.GetString() : null);
        }
        finally { executing = false; }
    }

    private sealed class EngineView(WtEngine engine) : IReadOnlyEngineView
    {
        public bool IsCompiled { get { lock (engine.gate) return !engine.disposed && engine.Revision > 0; } }

        private JsonElement Read(object query)
        {
            lock (engine.gate)
            {
                ObjectDisposedException.ThrowIf(engine.disposed, engine);
                return engine.Request(engine.staged ? new { stage = new { read = query } } : query);
            }
        }

        public JsonElement Explain(string path) => Read(new { explain = path }).GetProperty("explanation");

        private IReadOnlyList<CollectionRow> Rows(string path, string order) =>
            Read(new { rows = path }).GetProperty("rows").GetProperty(order)
                .Deserialize<CollectionRow[]>(JsonSerializerOptions.Web)!;

        public IReadOnlyList<CollectionRow> GetCollectionRows(string path) => Rows(path, "numeric");
        public IReadOnlyList<CollectionRow> GetPresentationRows(string path) => Rows(path, "presentation");

        public JsonElement GetValue(string path) =>
            IsCompiled && Explain(path).TryGetProperty("value", out var value) ? value : default;

        public bool IsFieldVisible(string path) => Explain(path).GetProperty("visible").GetBoolean();
    }

    public void RegisterFunction(string name, HostFunction function) => Operation(() =>
    {
        ArgumentNullException.ThrowIfNull(function);
        ArgumentNullException.ThrowIfNull(function.Evaluate);
        Request(new { checkFunction = new { name, arity = function.Arity } }, false);
        if (!functions.TryAdd(name, function)) throw new WellTautException("WT_DUPLICATE_FUNCTION", name);
    });

    public void RegisterPlugin(IWtPlugin plugin) => Operation(() =>
    {
        ArgumentNullException.ThrowIfNull(plugin);
        if (plugins.Any(item => ReferenceEquals(item, plugin))) return;
        plugin.Init(View);
        plugins.Add(plugin);
    });

    private sealed class Subscription(WtEngine engine) : IDisposable
    {
        public void Dispose()
        {
            lock (engine.gate) engine.listeners.Remove(this);
        }
    }

    public IDisposable Subscribe(Action<ChangeSet> listener)
    {
        ArgumentNullException.ThrowIfNull(listener);
        lock (gate)
        {
            ObjectDisposedException.ThrowIf(disposed, this);
            var subscription = new Subscription(this);
            listeners.Add(subscription, listener);
            return subscription;
        }
    }

    private void Report(Exception error)
    {
        try
        {
            if (onError != null) onError(error);
            else Trace.TraceError("{0}", error);
        }
        catch (Exception secondary) { Trace.TraceError("{0}", secondary); }
    }

    private void Notify(Action action)
    {
        try { action(); }
        catch (Exception error) { Report(error); }
    }

    public JsonElement Compile(object schema, object? options = null) => Operation(() =>
    {
        var declarations = JsonSerializer.SerializeToElement(schema, Calculator.ProtocolJson);
        var reply = Request(new { compile = new { schema = declarations, options = options ?? new { } } });
        Revision = reply.GetProperty("revision").GetUInt64();
        foreach (var plugin in plugins) Notify(() => plugin.OnCompile(declarations, View));
        return reply;
    });

    private ChangeSet Publish(JsonElement reply)
    {
        var change = new ChangeSet(reply);
        if (change.Revision == Revision) return change;
        Revision = change.Revision;
        foreach (var plugin in plugins) Notify(() => plugin.AfterTransaction(change, View));
        foreach (var listener in listeners.Values.ToArray()) Notify(() => listener(change));
        return change;
    }

    private void Derive(EngineCommand command)
    {
        Request(new { stage = new { apply = command } });
        while (true)
        {
            var derived = new List<EngineCommand>();
            foreach (var plugin in plugins)
            {
                foreach (var action in plugin.DeriveCommands(command, View))
                {
                    if (derived.Count == 256) throw new WellTautException("WT_MAX_DERIVED_COMMANDS_EXCEEDED");
                    derived.Add(action);
                }
            }
            var next = Request(new { stage = new { derive = derived } }).GetProperty("action");
            if (next.ValueKind == JsonValueKind.Null) return;
            command = next.Deserialize<EngineCommand>(Calculator.ProtocolJson)!;
        }
    }

    private ChangeSet Apply(IEnumerable<EngineCommand> commands, bool preview) => Operation(() =>
    {
        var batch = commands.ToArray();
        JsonElement reply;
        if (plugins.Count == 0)
        {
            reply = preview ? Request(new { preview = batch }) : Request(new { batch });
        }
        else
        {
            Request(new { stage = new { begin = (object?)null } }, false);
            staged = true;
            try
            {
                foreach (var command in batch) Derive(command);
                reply = preview ? Request(new { stage = new { seal = (object?)null } })
                    : Request(new { stage = new { finish = (object?)null } });
                staged = preview;
            }
            finally
            {
                if (staged)
                {
                    staged = false;
                    Request(new { stage = new { discard = (object?)null } }, false);
                }
            }
        }
        return preview ? new ChangeSet(reply) : Publish(reply);
    });

    public ChangeSet Execute(IEnumerable<EngineCommand> commands) => Apply(commands, false);
    public ChangeSet Preview(IEnumerable<EngineCommand> commands) => Apply(commands, true);
    public ChangeSet Dispatch(EngineCommand command) => Execute([command]);
    public ChangeSet SetValue(string path, object? value) => Dispatch(EngineCommand.SetValue(path, value));
    public ChangeSet Undo() => Operation(() => Publish(Request(new { undo = (object?)null })));
    public ChangeSet Redo() => Operation(() => Publish(Request(new { redo = (object?)null })));
    public JsonElement ExportState() => Operation(() => Request(new { export = (object?)null }).GetProperty("state"));
    public ChangeSet ImportState(JsonElement state) => Operation(() => Publish(Request(new { import = new { state } })));

    public void Dispose()
    {
        lock (gate)
        {
            if (disposed) return;
            if (active) throw new WellTautException("REENTRANT_TRANSACTION");
            active = true;
            try
            {
                for (var i = plugins.Count - 1; i >= 0; --i) Notify(plugins[i].OnDestroy);
            }
            finally
            {
                disposed = true;
                plugins.Clear();
                listeners.Clear();
                functions.Clear();
                validators.Clear();
                remote.Clear();
                onError = null;
                session.Dispose();
            }
        }
    }
}
