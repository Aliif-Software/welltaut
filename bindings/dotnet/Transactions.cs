using System.Text.Json;

namespace WellTaut;

public sealed partial class WtEngine
{
    private int remaining;

    private JsonElement Stage(string kind, object? payload = null) =>
        Request(new("stage", new Message(kind, payload)));

    private void Derive(EngineCommand command)
    {
        while (plugins.Count != 0)
        {
            var derived = new List<EngineCommand>();
            foreach (var plugin in plugins)
            {
                foreach (var action in plugin.DeriveCommands(command, View))
                {
                    if (remaining == 0) throw new WellTautException("WT_MAX_DERIVED_COMMANDS_EXCEEDED");
                    --remaining;
                    derived.Add(action);
                }
            }
            var next = Stage("derive", derived.ToArray()).GetProperty("action");
            if (next.ValueKind == JsonValueKind.Null) return;
            command = next.Deserialize(WireJson.Default.EngineCommand)!;
        }
    }

    private ChangeSet Staged(Action apply, bool preview, Action<IReadOnlyEngineView, ChangeSet>? read = null,
        Action<JsonElement>? check = null)
    {
        var started = Request(new("stage", new Message("begin")), false);
        var pending = true;
        Exception? failure = null;
        try
        {
            remaining = started.GetProperty("maxDerivedCommands").GetInt32();
            staged = true;
            apply();
            var reply = Stage(preview || check != null ? "seal" : "finish");
            if (check != null)
            {
                check(reply);
                if (!preview) reply = Stage("commit");
            }
            pending = preview;
            staged = false;
            if (!preview) return Publish(reply);

            var change = new ChangeSet(reply);
            if (read != null)
            {
                var view = new EngineView(this, preview: true);
                try { read(view, change); }
                finally { view.Expire(); }
            }
            return change;
        }
        catch (Exception error)
        {
            failure = error;
            throw;
        }
        finally
        {
            staged = false;
            if (pending && !Closed)
            {
                try { Request(new("stage", new Message("discard")), false); }
                catch (Exception cleanup) when (failure != null) { failure.Data["WellTaut.Discard"] = cleanup; }
            }
        }
    }

    private ChangeSet Apply(IEnumerable<EngineCommand> commands, bool preview,
        Action<IReadOnlyEngineView, ChangeSet>? read = null) => Operation(() =>
        ApplyCore(commands.ToArray(), preview, read));

    private ChangeSet ApplyCore(EngineCommand[] batch, bool preview,
        Action<IReadOnlyEngineView, ChangeSet>? read)
    {
        if (plugins.Count == 0 && read == null)
        {
            var reply = Request(new(preview ? "preview" : "batch", batch));
            return preview ? new ChangeSet(reply) : Publish(reply);
        }
        return Staged(() => StageCommands(batch), preview, read);
    }

    private void StageCommands(EngineCommand[] batch)
    {
        foreach (var command in batch)
        {
            Stage("apply", command);
            Derive(command);
        }
    }

    /// <summary>Apply commands and plugin derivations as one atomic transaction.</summary>
    public ChangeSet Execute(IEnumerable<EngineCommand> commands) => Apply(commands, false);

    /// <summary>Return the changes a batch would cause without publishing them.</summary>
    public ChangeSet Preview(IEnumerable<EngineCommand> commands) => Apply(commands, true);

    private static bool IsAsyncResult(Type type) =>
        typeof(Task).IsAssignableFrom(type) || type == typeof(ValueTask) ||
        (type.IsGenericType && type.GetGenericTypeDefinition() == typeof(ValueTask<>));

    /// <summary>Read the tentative document synchronously. The supplied view expires after the callback.</summary>
    /// <exception cref="ArgumentException">The projection returns a Task or ValueTask.</exception>
    public T WithPreview<T>(IEnumerable<EngineCommand> commands, Func<IReadOnlyEngineView, ChangeSet, T> project)
    {
        ArgumentNullException.ThrowIfNull(project);
        if (IsAsyncResult(typeof(T)))
            throw new ArgumentException("A preview callback must be synchronous.", nameof(project));
        T result = default!;
        Apply(commands, true, (view, change) =>
        {
            result = project(view, change);
            // A projection returning object or an interface can still box an awaitable.
            if (result != null && IsAsyncResult(result.GetType()))
                throw new ArgumentException("A preview callback must be synchronous.", nameof(project));
        });
        return result;
    }

    /// <summary>Commit a single command and any plugin derivations.</summary>
    public ChangeSet Dispatch(EngineCommand command) => Execute([command]);

    private const long MaxSafeInteger = 9_007_199_254_740_991L;

    private static bool TryScalarValue(object? value, out double number, out int mode)
    {
        switch (value)
        {
            case bool flag:
                number = flag ? 1.0 : 0.0;
                mode = 3;
                return true;
            case int i:
                number = i;
                mode = 0;
                return true;
            case long l when l is >= -MaxSafeInteger and <= MaxSafeInteger:
                number = l;
                mode = 0;
                return true;
            case double d when double.IsFinite(d):
                number = d == 0.0 ? 0.0 : d;
                mode = 0;
                return true;
            default:
                number = 0;
                mode = 0;
                return false;
        }
    }

    private static bool TryEncodeAsciiPath(string? path, Span<byte> target)
    {
        if (path is null || path.Length == 0 || path.Length > target.Length) return false;
        for (var i = 0; i < path.Length; i++)
        {
            var ch = path[i];
            if (ch >= 128) return false;
            target[i] = (byte)ch;
        }
        return true;
    }

    /// <summary>Assign a field value, including an explicit null.</summary>
    public ChangeSet SetValue(string path, object? value) => Operation(() =>
    {
        if (plugins.Count == 0 && functions.Count == 0 && !staged &&
            TryScalarValue(value, out var number, out var mode))
        {
            Span<byte> pathBytes = stackalloc byte[255];
            if (TryEncodeAsciiPath(path, pathBytes))
            {
                if (executing) throw new WellTautException("REENTRANT_TRANSACTION");
                executing = true;
                JsonElement reply;
                bool handled;
                try { handled = session.TryEditScalar(pathBytes[..path.Length], number, mode, out reply); }
                finally { executing = false; }
                if (handled) return Publish(Protocol.Check(reply));
            }
        }
        return ApplyCore([EngineCommand.SetValue(path, value)], preview: false, read: null);
    });

    /// <summary>Restore the previous committed state when history is enabled.</summary>
    public ChangeSet Undo() => Operation(() => Publish(Request(new("undo"))));

    /// <summary>Reapply an undone change.</summary>
    public ChangeSet Redo() => Operation(() => Publish(Request(new("redo"))));

    /// <summary>Return a V2 document snapshot, including stable row identities and order.</summary>
    public JsonElement ExportState() => Operation(() => Request(new("export")).GetProperty("state"));

    /// <summary>Restore a snapshot. Options include applyDefaults and allowSchemaVersionMismatch.</summary>
    public ChangeSet ImportState(JsonElement state, object? options = null) => Operation(() =>
        Publish(Request(new("import", new Message { ["state"] = state, ["options"] = Protocol.Options(options) }))));

    /// <summary>Check declarations against the registered functions without replacing the current schema.</summary>
    public JsonElement Lint(object schema, object? options = null) => Operation(() =>
        Request(new("lint", new Message
        {
            ["schema"] = Protocol.Element(schema), ["options"] = Protocol.Options(options),
            ["custom"] = functions.Keys.ToArray()
        }), false).GetProperty("lint"));

    /// <summary>Apply rename and default steps to a snapshot without changing the live document.</summary>
    public JsonElement Migrate(JsonElement state, object steps) => Operation(() =>
        Request(new("migrate", new Message { ["state"] = state, ["steps"] = Protocol.Element(steps) }), false)
            .GetProperty("state"));

    /// <summary>Project nested data in presentation order, optionally replacing values with their field paths.</summary>
    public JsonElement ExportStructuredData(bool includeComputed = true, bool leafPaths = false) => Operation(() =>
        Request(new("structuredExport", new Message { ["includeComputed"] = includeComputed, ["leafPaths"] = leafPaths }),
            false).GetProperty("data"));

    /// <summary>Import nested data using patch or replace mode. Derivations run as part of this transaction.</summary>
    public ChangeSet ImportStructuredData(object data, string mode, bool applyDefaults = false) => Operation(() =>
    {
        var input = new Message { ["data"] = Protocol.Element(data), ["mode"] = mode, ["applyDefaults"] = applyDefaults };
        if (plugins.Count == 0) return Publish(Request(new("structuredImport", input)));
        return Staged(() =>
        {
            Stage("structuredBegin", input);
            while (true)
            {
                var action = Stage("structuredNext").GetProperty("action");
                if (action.ValueKind == JsonValueKind.Null) return;
                Derive(action.Deserialize(WireJson.Default.EngineCommand)! with { Origin = "SYSTEM" });
            }
        }, preview: false);
    });
}
