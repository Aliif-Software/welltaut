import { InMemoryBlackboard } from './blackboard';
import type { ActiveTransactionTrace } from './engine-evaluation';
import { type EngineOptions } from './engine-options';
import { WtSchema, ChangeSet, IBlackboard } from './model';
import { PatternCache } from './pattern-cache';
import { TransactionCoordinator, TransactionFrameManager, emptyChangeSet } from './transaction';

export class TransactionSession {
  readonly transactionCoordinator: TransactionCoordinator;
  readonly blackboard: IBlackboard;
  readonly patterns = new PatternCache();
  readonly frameManager = new TransactionFrameManager();
  inPreview = false;
  private clock: EngineOptions['clock'];
  readonly clockFn = () => this.clock?.() ?? Date.now();
  private idGeneratorFn: EngineOptions['idGenerator'];
  onTraceFn: EngineOptions['onTrace'];
  activeTrace: ActiveTransactionTrace | null = null;

  constructor(options: EngineOptions, schema: () => WtSchema) {
    this.updateRuntimeCallbacks(options);
    this.blackboard = options.blackboard ?? new InMemoryBlackboard();
    this.transactionCoordinator = new TransactionCoordinator(
      this.blackboard,
      () => this.generateTransactionId(),
      this.clockFn,
    );
    this.transactionCoordinator.setSchemaProvider(schema);
  }

  cancel(): void {
    while (this.transactionCoordinator.isActive()) {
      this.transactionCoordinator.rollback();
    }
    this.activeTrace = null;
    this.inPreview = false;
  }

  emptyChangeSet(): ChangeSet {
    return emptyChangeSet(this.generateTransactionId(), this.clockFn());
  }

  private generateTransactionId(): string {
    if (this.idGeneratorFn) {
      return this.idGeneratorFn();
    }
    return `txn-${this.clockFn()}-${Math.random().toString(36).substring(2, 9)}`;
  }

  updateRuntimeCallbacks(options?: Pick<EngineOptions, 'clock' | 'idGenerator' | 'onTrace'>): void {
    this.clock = options?.clock;
    this.idGeneratorFn = options?.idGenerator;
    this.onTraceFn = options?.onTrace;
  }
}
