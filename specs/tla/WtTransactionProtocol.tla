---------------------- MODULE WtTransactionProtocol ----------------------
(*
 * Formal specification of @welltaut/core
 * Transaction, Re-entrancy, History (Undo/Redo), and Async Validation Protocol.
 *
 * Design decisions encoded:
 *   1. Re-entrant dispatch inside a commit hook -> FIFO pendingQueue (drained after isEmitting = FALSE).
 *   2. Undo / Redo while txDepth > 0 -> disallowed (synchronous throw in implementation).
 *   3. SchemaRecompile -> atomically clears history stack and invalidates all validation epochs.
 *)
EXTENDS Naturals, Sequences, FiniteSets, TLC

CONSTANTS
    Fields,          \* e.g. {"f1", "f2"}
    Values,          \* e.g. {0, 1, 2}
    MaxRevision,     \* Bound for finite model checking, e.g. 4
    MaxTxDepth,      \* e.g. 2
    MaxQueueLen      \* e.g. 2

VARIABLES
    txDepth,         \* Nat: active batch nesting depth (0 = idle)
    staged,          \* [Fields -> Values]: uncommitted batch buffer
    hasStagedChange, \* BOOLEAN: whether current batch actually mutated staged state
    isEmitting,      \* BOOLEAN: TRUE while commit/validation hooks are running
    pendingQueue,    \* Seq([field: Fields, val: Values]): FIFO re-entrant dispatches
    revision,        \* Nat: monotonic committed state version
    validationVersion, \* Nat: monotonic validation epoch version, independent of revision
    state,           \* [Fields -> Values]: committed blackboard state
    undoStack,       \* Seq([Fields -> Values]): prior committed snapshots
    redoStack,       \* Seq([Fields -> Values]): undone committed snapshots
    valEpoch,        \* [Fields -> Nat]: current valid epoch per field
    valStatus,       \* [Fields -> {"Idle", "Pending", "Settled"}]
    valResultEpoch,  \* [Fields -> Nat]: epoch of last accepted async validation result
    inFlight,        \* SUBSET [field: Fields, epoch: Nat]: spawned async validators
    waiters,         \* Nat: number of active awaitValidationSummary() callers
    emittedRevs      \* Seq(Nat): sequence of revisions observed by subscribers

vars == <<
    txDepth, staged, hasStagedChange, isEmitting, pendingQueue,
    revision, validationVersion, state, undoStack, redoStack,
    valEpoch, valStatus, valResultEpoch, inFlight, waiters, emittedRevs
>>

ZeroState == [f \in Fields |-> CHOOSE v \in Values : TRUE]

Init ==
    /\ txDepth = 0
    /\ staged = ZeroState
    /\ hasStagedChange = FALSE
    /\ isEmitting = FALSE
    /\ pendingQueue = <<>>
    /\ revision = 0
    /\ validationVersion = 0
    /\ state = ZeroState
    /\ undoStack = <<>>
    /\ redoStack = <<>>
    /\ valEpoch = [f \in Fields |-> 0]
    /\ valStatus = [f \in Fields |-> "Idle"]
    /\ valResultEpoch = [f \in Fields |-> 0]
    /\ inFlight = {}
    /\ waiters = 0
    /\ emittedRevs = <<>>

\* Helper: fields whose value differs between two states
ChangedFields(s1, s2) == {f \in Fields : s1[f] # s2[f]}

\* Helper: bump epoch and spawn async validator for affected fields
BumpValidation(affected) ==
    /\ validationVersion' = validationVersion + 1
    /\ valEpoch' = [f \in Fields |-> IF f \in affected THEN valEpoch[f] + 1 ELSE valEpoch[f]]
    /\ valStatus' = [f \in Fields |-> IF f \in affected THEN "Pending" ELSE valStatus[f]]
    /\ inFlight' = inFlight \cup {[field |-> f, epoch |-> valEpoch[f] + 1] : f \in affected}

\* 1. Begin a batch (supports nesting up to MaxTxDepth)
BeginBatch ==
    /\ ~isEmitting
    /\ txDepth < MaxTxDepth
    /\ IF txDepth = 0
       THEN /\ staged' = state
            /\ hasStagedChange' = FALSE
       ELSE UNCHANGED <<staged, hasStagedChange>>
    /\ txDepth' = txDepth + 1
    /\ UNCHANGED <<
        isEmitting, pendingQueue, revision, validationVersion, state, undoStack, redoStack,
        valEpoch, valStatus, valResultEpoch, inFlight, waiters, emittedRevs
       >>

\* 2. Stage a mutation inside an open batch
StageMutation(f, v) ==
    /\ ~isEmitting
    /\ txDepth > 0
    /\ staged' = [staged EXCEPT ![f] = v]
    /\ hasStagedChange' = (hasStagedChange \/ (staged[f] # v))
    /\ UNCHANGED <<
        txDepth, isEmitting, pendingQueue, revision, validationVersion, state, undoStack, redoStack,
        valEpoch, valStatus, valResultEpoch, inFlight, waiters, emittedRevs
       >>

\* 3. End a nested batch (txDepth > 1 -> decrements without committing)
EndNestedBatch ==
    /\ ~isEmitting
    /\ txDepth > 1
    /\ txDepth' = txDepth - 1
    /\ UNCHANGED <<
        staged, hasStagedChange, isEmitting, pendingQueue, revision, validationVersion, state,
        undoStack, redoStack, valEpoch, valStatus, valResultEpoch, inFlight,
        waiters, emittedRevs
       >>

\* 4. Commit a top-level batch (txDepth = 1 -> 0)
CommitTopBatch ==
    /\ ~isEmitting
    /\ txDepth = 1
    /\ LET affected == ChangedFields(state, staged) IN
       IF affected = {}
       THEN \* No-op batch: 0 emissions, history & validation untouched
            /\ txDepth' = 0
            /\ hasStagedChange' = FALSE
            /\ UNCHANGED <<
                staged, isEmitting, pendingQueue, revision, validationVersion, state, undoStack, redoStack,
                valEpoch, valStatus, valResultEpoch, inFlight, waiters, emittedRevs
               >>
       ELSE
            /\ txDepth' = 0
            /\ hasStagedChange' = FALSE
            /\ state' = staged
            /\ revision' = revision + 1
            /\ undoStack' = Append(undoStack, state)
            /\ redoStack' = <<>>
            /\ BumpValidation(affected)
            /\ isEmitting' = TRUE
            /\ emittedRevs' = Append(emittedRevs, revision + 1)
            /\ UNCHANGED <<staged, pendingQueue, valResultEpoch, waiters>>

\* 5. Abort top-level batch (cycle detected or rule threw): atomic rollback
AbortBatch ==
    /\ ~isEmitting
    /\ txDepth > 0
    /\ txDepth' = 0
    /\ staged' = state
    /\ hasStagedChange' = FALSE
    /\ UNCHANGED <<
        isEmitting, pendingQueue, revision, validationVersion, state, undoStack, redoStack,
        valEpoch, valStatus, valResultEpoch, inFlight, waiters, emittedRevs
       >>

\* 6. Re-entrant dispatch while commit hook is emitting -> enqueue FIFO
ReentrantDispatch(f, v) ==
    /\ isEmitting
    /\ Len(pendingQueue) < MaxQueueLen
    /\ pendingQueue' = Append(pendingQueue, [field |-> f, val |-> v])
    /\ UNCHANGED <<
        txDepth, staged, hasStagedChange, isEmitting, revision, validationVersion, state,
        undoStack, redoStack, valEpoch, valStatus, valResultEpoch, inFlight,
        waiters, emittedRevs
       >>

\* 7. Finish current emission and drain next queued re-entrant command if any
FinishEmit ==
    /\ isEmitting
    /\ IF Len(pendingQueue) = 0
       THEN /\ isEmitting' = FALSE
            /\ pendingQueue' = <<>>
            /\ UNCHANGED <<
                txDepth, staged, hasStagedChange, revision, validationVersion, state, undoStack, redoStack,
                valEpoch, valStatus, valResultEpoch, inFlight, waiters, emittedRevs
               >>
       ELSE LET cmd == Head(pendingQueue)
                nextState == [state EXCEPT ![cmd.field] = cmd.val]
                affected == ChangedFields(state, nextState) IN
            /\ pendingQueue' = Tail(pendingQueue)
            /\ IF affected = {}
               THEN /\ isEmitting' = (Len(Tail(pendingQueue)) > 0)
                    /\ UNCHANGED <<
                        txDepth, staged, hasStagedChange, revision, validationVersion, state, undoStack, redoStack,
                        valEpoch, valStatus, valResultEpoch, inFlight, waiters, emittedRevs
                       >>
               ELSE /\ state' = nextState
                    /\ staged' = nextState
                    /\ revision' = revision + 1
                    /\ undoStack' = Append(undoStack, state)
                    /\ redoStack' = <<>>
                    /\ BumpValidation(affected)
                    /\ isEmitting' = TRUE
                    /\ emittedRevs' = Append(emittedRevs, revision + 1)
                    /\ UNCHANGED <<txDepth, hasStagedChange, valResultEpoch, waiters>>

\* 8. Undo (strictly disallowed when txDepth > 0 or isEmitting)
Undo ==
    /\ ~isEmitting
    /\ txDepth = 0
    /\ Len(undoStack) > 0
    /\ LET prevState == undoStack[Len(undoStack)]
           affected == ChangedFields(state, prevState) IN
       /\ undoStack' = SubSeq(undoStack, 1, Len(undoStack) - 1)
       /\ redoStack' = Append(redoStack, state)
       /\ state' = prevState
       /\ staged' = prevState
       /\ revision' = revision + 1
       /\ BumpValidation(affected)
       /\ isEmitting' = TRUE
       /\ emittedRevs' = Append(emittedRevs, revision + 1)
       /\ UNCHANGED <<txDepth, hasStagedChange, pendingQueue, valResultEpoch, waiters>>

\* 9. Redo (strictly disallowed when txDepth > 0 or isEmitting)
Redo ==
    /\ ~isEmitting
    /\ txDepth = 0
    /\ Len(redoStack) > 0
    /\ LET nextState == redoStack[Len(redoStack)]
           affected == ChangedFields(state, nextState) IN
       /\ redoStack' = SubSeq(redoStack, 1, Len(redoStack) - 1)
       /\ undoStack' = Append(undoStack, state)
       /\ state' = nextState
       /\ staged' = nextState
       /\ revision' = revision + 1
       /\ BumpValidation(affected)
       /\ isEmitting' = TRUE
       /\ emittedRevs' = Append(emittedRevs, revision + 1)
       /\ UNCHANGED <<txDepth, hasStagedChange, pendingQueue, valResultEpoch, waiters>>

\* 10. SchemaRecompile (clears history stack, bumps revision, invalidates all epochs)
SchemaRecompile ==
    /\ ~isEmitting
    /\ txDepth = 0
    /\ revision' = revision + 1
    /\ undoStack' = <<>>
    /\ redoStack' = <<>>
    /\ BumpValidation(Fields)
    /\ isEmitting' = TRUE
    /\ emittedRevs' = Append(emittedRevs, revision + 1)
    /\ UNCHANGED <<txDepth, staged, hasStagedChange, pendingQueue, state, valResultEpoch, waiters>>

\* 11. Async validation settles (in-order OR out-of-order stale completion)
AsyncResolve(req) ==
    /\ req \in inFlight
    /\ inFlight' = inFlight \ {req}
    /\ IF req.epoch = valEpoch[req.field]
       THEN \* Current epoch: accept result; advance validationVersion without touching revision or history
            /\ validationVersion' = validationVersion + 1
            /\ valStatus' = [valStatus EXCEPT ![req.field] = "Settled"]
            /\ valResultEpoch' = [valResultEpoch EXCEPT ![req.field] = req.epoch]
       ELSE \* Stale epoch: drop silently
            /\ UNCHANGED <<validationVersion, valStatus, valResultEpoch>>
    /\ UNCHANGED <<
        txDepth, staged, hasStagedChange, isEmitting, pendingQueue,
        revision, state, undoStack, redoStack, valEpoch, waiters, emittedRevs
       >>

\* 12. Caller starts awaiting validation summary
RegisterWaiter ==
    /\ waiters < 2
    /\ waiters' = waiters + 1
    /\ UNCHANGED <<
        txDepth, staged, hasStagedChange, isEmitting, pendingQueue,
        revision, validationVersion, state, undoStack, redoStack, valEpoch, valStatus,
        valResultEpoch, inFlight, emittedRevs
       >>

\* 13. Wake all waiters when no field is Pending and not mid-batch
WakeWaiters ==
    /\ waiters > 0
    /\ txDepth = 0
    /\ ~isEmitting
    /\ \A f \in Fields : valStatus[f] # "Pending"
    /\ waiters' = 0
    /\ UNCHANGED <<
        txDepth, staged, hasStagedChange, isEmitting, pendingQueue,
        revision, validationVersion, state, undoStack, redoStack, valEpoch, valStatus,
        valResultEpoch, inFlight, emittedRevs
       >>

Next ==
    \/ BeginBatch
    \/ \E f \in Fields, v \in Values : StageMutation(f, v)
    \/ EndNestedBatch
    \/ CommitTopBatch
    \/ AbortBatch
    \/ \E f \in Fields, v \in Values : ReentrantDispatch(f, v)
    \/ FinishEmit
    \/ Undo
    \/ Redo
    \/ SchemaRecompile
    \/ \E req \in inFlight : AsyncResolve(req)
    \/ RegisterWaiter
    \/ WakeWaiters

\* Fairness: open batches eventually close, emissions finish, in-flight validators settle, waiters wake
Fairness ==
    /\ WF_vars(EndNestedBatch \/ CommitTopBatch \/ AbortBatch)
    /\ WF_vars(FinishEmit)
    /\ \A req \in [field: Fields, epoch: 1..MaxRevision] : WF_vars(AsyncResolve(req))
    /\ WF_vars(WakeWaiters)

Spec == Init /\ [][Next]_vars /\ Fairness

\* ============================================================================
\* BOUND AND SAFETY INVARIANTS (I1 - I5)
\* ============================================================================

\* Finite-state bound is a TLC CONSTRAINT, not a guard hidden in each action.
RevisionBound == revision <= MaxRevision

\* I2: Observed snapshot revisions are strictly monotonically increasing
MonotonicSnapshotOrder ==
    \A i \in 1..(Len(emittedRevs) - 1) : emittedRevs[i] < emittedRevs[i + 1]

\* I1: Number of emitted revisions never exceeds committed revision count
SingleFireBound ==
    Len(emittedRevs) = revision

\* I4: Accepted validation result epoch never exceeds current field epoch,
\*     and if Settled, result epoch MUST equal current epoch (no stale taint)
NoStaleAsyncTaint ==
    \A f \in Fields :
        /\ valResultEpoch[f] <= valEpoch[f]
        /\ (valStatus[f] = "Settled") => (valResultEpoch[f] = valEpoch[f])

\* No field is left Pending without a matching current-epoch in-flight validator
NoOrphanedPending ==
    \A f \in Fields :
        (valStatus[f] = "Pending") => ([field |-> f, epoch |-> valEpoch[f]] \in inFlight)

\* ============================================================================
\* LIVENESS PROPERTY (I6)
\* ============================================================================

\* Aborted batches and queued no-ops can keep waiters blocked without a new revision.
\* Once callers stop opening batches and queuing writes, fairness must still drain
\* any remaining work and wake waiters after the last commit.
MutationsStop ==
    <>[][ /\ txDepth' <= txDepth
          /\ Len(pendingQueue') <= Len(pendingQueue)
          /\ UNCHANGED revision
        ]_vars

WaitersEventuallyResolve ==
    MutationsStop => ((waiters > 0) ~> (waiters = 0))

=============================================================================
