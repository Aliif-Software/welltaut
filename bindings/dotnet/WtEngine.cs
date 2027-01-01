using System.Diagnostics;
using System.Text.Json;

namespace WellTaut;

/// <summary>One document with its own rules, callbacks, history and native session.</summary>
/// <remarks>Dispose the engine to close its session. The runtime can serve other engines.</remarks>
public sealed partial class WtEngine : IFunctionRegistry, IValidatorRegistry, IDisposable
{
    // Explicit library paths must work even when the packaged asset is absent.
    private static readonly Lazy<WtRuntime> DefaultRuntime = new(static () => new WtRuntime());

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
    private bool Closed => disposed || session.IsClosed;

    /// <summary>Open a document on the shared, lazily loaded default runtime.</summary>
    public WtEngine() : this(DefaultRuntime.Value) { }

    /// <summary>Open a document and report callback errors to the supplied handler.</summary>
    public WtEngine(Action<Exception>? onError) : this(DefaultRuntime.Value, onError) { }

    /// <summary>Open a document on a caller-owned runtime. Disposing the engine leaves the runtime open.</summary>
    public WtEngine(WtRuntime runtime, Action<Exception>? onError = null)
    {
        ArgumentNullException.ThrowIfNull(runtime);
        this.onError = onError;
        View = new EngineView(this);
        session = runtime.CreateSession();
    }

    /// <summary>Evaluate an independent UTF-8 JSON request on the default runtime without opening a document.</summary>
    public static JsonElement Calculate(ReadOnlySpan<byte> request) => DefaultRuntime.Value.Calculate(request);

    /// <summary>Read the current document. Plugin derivations see tentative writes.</summary>
    public IReadOnlyEngineView View { get; }
    /// <summary>Latest published revision, or zero before compilation.</summary>
    public ulong Revision { get; private set; }

    private T Operation<T>(Func<T> operation)
    {
        lock (gate)
        {
            ObjectDisposedException.ThrowIf(Closed, this);
            if (active) throw new WellTautException("REENTRANT_TRANSACTION");
            active = true;
            try { return operation(); }
            finally { active = false; }
        }
    }

    private void Operation(Action operation) => Operation(() => { operation(); return true; });

    private JsonElement Request(Message command, bool evaluate = true)
    {
        if (executing) throw new WellTautException("REENTRANT_TRANSACTION");
        executing = true;
        try
        {
            var reply = evaluate && functions.Count > 0 ? session.ExecuteWithFunctions(command, functions)
                : session.Execute(Protocol.Encode(command));
            return Protocol.Check(reply);
        }
        finally { executing = false; }
    }

    private sealed class EngineView(WtEngine engine, bool preview = false) : IReadOnlyEngineView
    {
        private bool expired;

        internal void Expire() => expired = true;

        private void CheckScope()
        {
            if (expired) throw new WellTautException("WT_NO_ACTIVE_TRANSACTION");
        }

        public bool IsCompiled
        {
            get
            {
                lock (engine.gate)
                {
                    CheckScope();
                    return !engine.Closed && engine.Revision > 0;
                }
            }
        }

        private JsonElement Read(string operation, string path)
        {
            lock (engine.gate)
            {
                CheckScope();
                ObjectDisposedException.ThrowIf(engine.Closed, engine);
                var query = new Message(operation, path);
                return engine.staged || preview ? engine.Stage("read", query) : engine.Request(query, evaluate: false);
            }
        }

        public JsonElement Explain(string path) => Read("explain", path).GetProperty("explanation");

        private IReadOnlyList<CollectionRow> Rows(string path, string order) =>
            Read("rows", path).GetProperty("rows").GetProperty(order)
                .Deserialize(WireJson.Default.CollectionRowArray)!;

        public IReadOnlyList<CollectionRow> GetCollectionRows(string path) => Rows(path, "numeric");
        public IReadOnlyList<CollectionRow> GetPresentationRows(string path) => Rows(path, "presentation");

        public Cell GetCell(string path)
        {
            var cell = Read("cell", path).GetProperty("cell");
            cell.TryGetProperty("value", out var value);
            cell.TryGetProperty("error", out var error);
            return new(cell.GetProperty("exists").GetBoolean(), cell.GetProperty("visible").GetBoolean(), value, error);
        }

        public JsonElement GetValue(string path)
        {
            lock (engine.gate) return IsCompiled ? GetCell(path).Value : default;
        }

        public bool IsFieldVisible(string path)
        {
            var field = Read("lookup", path).GetProperty("field");
            return field.ValueKind == JsonValueKind.Null || field.GetProperty("visible").GetBoolean();
        }
    }

    /// <inheritdoc/>
    public void RegisterFunction(string name, HostFunction function) => Operation(() =>
    {
        ArgumentNullException.ThrowIfNull(function);
        ArgumentNullException.ThrowIfNull(function.Evaluate);
        Request(new("checkFunction", new Message { ["name"] = name, ["arity"] = function.Arity }), false);
        if (!functions.TryAdd(name, function)) throw new WellTautException("WT_DUPLICATE_FUNCTION", name);
    });

    /// <summary>Install an extension once per object identity.</summary>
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

    /// <summary>Observe effective commits until the subscription is disposed.</summary>
    public IDisposable Subscribe(Action<ChangeSet> listener)
    {
        ArgumentNullException.ThrowIfNull(listener);
        lock (gate)
        {
            ObjectDisposedException.ThrowIf(Closed, this);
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

    /// <summary>Compile a new schema, replacing the document only on success.</summary>
    public JsonElement Compile(object schema, object? options = null) => Operation(() =>
    {
        var declarations = Protocol.Element(schema);
        var reply = Request(new("compile", new Message { ["schema"] = declarations, ["options"] = Protocol.Options(options) }));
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

    /// <summary>Tear down plugins, clear subscriptions and release the session.</summary>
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
