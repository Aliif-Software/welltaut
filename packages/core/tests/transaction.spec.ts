import { describe, it, expect, beforeEach } from 'vitest';

import { InMemoryBlackboard } from '../src/core/blackboard';
import { SetValueCommand, DeleteCommand, ResetCommand } from '../src/core/model';
import { cloneValue, TransactionCoordinator } from '../src/core/transaction';

it('detaches unvalidated records and dates without interpreting __proto__ as a prototype', () => {
  const date = new Date(123);
  const source = { ['__proto__']: { date }, values: [-0] };
  const copy = cloneValue(source);
  date.setTime(456);
  source.values[0] = 1;
  expect(copy).toStrictEqual({ ['__proto__']: { date: new Date(123) }, values: [0] });
  expect(Object.getPrototypeOf(copy)).toBe(Object.prototype);
});

describe('TransactionCoordinator', () => {
  let blackboard: InMemoryBlackboard;
  let coordinator: TransactionCoordinator;

  beforeEach(() => {
    blackboard = new InMemoryBlackboard();
    coordinator = new TransactionCoordinator(blackboard, () => 'test-id-123');
  });

  describe('basic lifecycle', () => {
    it('should begin a transaction', () => {
      expect(coordinator.isActive()).toBe(false);
      coordinator.begin();
      expect(coordinator.isActive()).toBe(true);
    });

    it('should throw when beginning an active transaction', () => {
      coordinator.begin();
      expect(() => coordinator.begin()).toThrow('Transaction already active');
    });

    it('should throw when committing without active transaction', () => {
      expect(() => coordinator.commit()).toThrow('No active transaction to commit');
    });

    it('should throw when rolling back without active transaction', () => {
      expect(() => coordinator.rollback()).toThrow('No active transaction to rollback');
    });

    it('should reset state after rollback', () => {
      coordinator.begin();
      coordinator.applyCommand({
        path: 'Price',
        type: 'SET_VALUE',
        payload: 100,
      } as SetValueCommand);

      coordinator.rollback();

      expect(coordinator.isActive()).toBe(false);
      expect(blackboard.get('Price')).toBeUndefined();
    });
  });

  describe('SET_VALUE command', () => {
    it('should apply SET_VALUE to pending changes', () => {
      coordinator.begin();

      coordinator.applyCommand({
        path: 'Price',
        type: 'SET_VALUE',
        payload: 100,
      } as SetValueCommand);

      const pending = coordinator.getPendingChanges();
      expect(pending.get('Price')).toEqual({ kind: 'value', value: 100 });
    });

    it('should commit SET_VALUE to blackboard', () => {
      coordinator.begin();

      coordinator.applyCommand({
        path: 'Price',
        type: 'SET_VALUE',
        payload: 100,
      } as SetValueCommand);

      const changeSet = coordinator.commit();

      expect(blackboard.get('Price')).toEqual({ kind: 'value', value: 100 });
      expect(changeSet.changes['Price']).toBe(100);
      expect(changeSet.transactionId).toBe('test-id-123');
    });

    it('should support multiple SET_VALUE commands', () => {
      coordinator.begin();

      coordinator.applyCommand({ path: 'A', type: 'SET_VALUE', payload: 1 } as SetValueCommand);
      coordinator.applyCommand({ path: 'B', type: 'SET_VALUE', payload: 2 } as SetValueCommand);
      coordinator.applyCommand({ path: 'C', type: 'SET_VALUE', payload: 3 } as SetValueCommand);

      const changeSet = coordinator.commit();

      expect(Object.keys(changeSet.changes)).toHaveLength(3);
      expect(changeSet.changes['A']).toBe(1);
      expect(changeSet.changes['B']).toBe(2);
      expect(changeSet.changes['C']).toBe(3);
    });

    it('should overwrite previous value for same path', () => {
      coordinator.begin();

      coordinator.applyCommand({ path: 'X', type: 'SET_VALUE', payload: 1 } as SetValueCommand);
      coordinator.applyCommand({ path: 'X', type: 'SET_VALUE', payload: 2 } as SetValueCommand);

      const pending = coordinator.getPendingChanges();
      expect(pending.get('X')).toEqual({ kind: 'value', value: 2 });
    });
  });

  describe('DELETE command', () => {
    it('should mark path for deletion', () => {
      // Setup initial state
      blackboard.set('Price', { kind: 'value', value: 100 });

      coordinator.begin();
      coordinator.applyCommand({
        path: 'Price',
        type: 'DELETE',
      } as DeleteCommand);

      const changeSet = coordinator.commit();

      expect(blackboard.get('Price')).toBeUndefined();
      expect(changeSet.deletedPaths).toContain('Price');
    });

    it('should remove from pending changes if deleted', () => {
      coordinator.begin();

      coordinator.applyCommand({ path: 'X', type: 'SET_VALUE', payload: 100 } as SetValueCommand);
      coordinator.applyCommand({ path: 'X', type: 'DELETE' } as DeleteCommand);

      const pending = coordinator.getPendingChanges();
      expect(pending.has('X')).toBe(false);
    });

    it('should support SET_VALUE after DELETE (undelete)', () => {
      coordinator.begin();

      coordinator.applyCommand({ path: 'X', type: 'DELETE' } as DeleteCommand);
      coordinator.applyCommand({ path: 'X', type: 'SET_VALUE', payload: 100 } as SetValueCommand);

      const pending = coordinator.getPendingChanges();
      expect(pending.get('X')).toEqual({ kind: 'value', value: 100 });

      const changeSet = coordinator.commit();
      expect(changeSet.deletedPaths).not.toContain('X');
    });
  });

  describe('RESET command', () => {
    beforeEach(() => {
      // Setup nested structure
      blackboard.set('User.Name', { kind: 'value', value: 'John' });
      blackboard.set('User.Age', { kind: 'value', value: 30 });
      blackboard.set('User.Address.City', { kind: 'value', value: 'NYC' });
    });

    it('should RESET single PATH with DELETE mode', () => {
      coordinator.begin();
      coordinator.applyCommand({
        path: 'User.Name',
        type: 'RESET',
        payload: { scope: 'PATH', mode: 'DELETE' },
      } as ResetCommand);

      coordinator.commit();

      expect(blackboard.get('User.Name')).toBeUndefined();
      expect(blackboard.get('User.Age')).toBeDefined();
    });

    it('should RESET SUBTREE with DELETE mode', () => {
      coordinator.begin();
      coordinator.applyCommand({
        path: 'User',
        type: 'RESET',
        payload: { scope: 'SUBTREE', mode: 'DELETE' },
      } as ResetCommand);

      const changeSet = coordinator.commit();

      expect(blackboard.get('User.Name')).toBeUndefined();
      expect(blackboard.get('User.Age')).toBeUndefined();
      expect(blackboard.get('User.Address.City')).toBeUndefined();
      expect(changeSet.deletedPaths).toContain('User.Name');
      expect(changeSet.deletedPaths).toContain('User.Age');
      expect(changeSet.deletedPaths).toContain('User.Address.City');
    });

    it('should default to PATH scope and DELETE mode', () => {
      coordinator.begin();
      coordinator.applyCommand({
        path: 'User.Name',
        type: 'RESET',
      } as ResetCommand);

      coordinator.commit();

      expect(blackboard.get('User.Name')).toBeUndefined();
    });
  });

  describe('ChangeSet invariants', () => {
    it('should never include same path in both changes and errors', () => {
      // This would require error handling in transaction
      // For now, verify structure is correct
      coordinator.begin();
      coordinator.applyCommand({ path: 'A', type: 'SET_VALUE', payload: 1 } as SetValueCommand);

      const changeSet = coordinator.commit();

      const changePaths = Object.keys(changeSet.changes);
      const errorPaths = Object.keys(changeSet.errors);

      const intersection = changePaths.filter((p) => errorPaths.includes(p));
      expect(intersection).toHaveLength(0);
    });

    it('should include timestamp', () => {
      const before = Date.now();
      coordinator.begin();
      coordinator.applyCommand({ path: 'X', type: 'SET_VALUE', payload: 1 } as SetValueCommand);
      const changeSet = coordinator.commit();
      const after = Date.now();

      expect(changeSet.timestamp).toBeGreaterThanOrEqual(before);
      expect(changeSet.timestamp).toBeLessThanOrEqual(after);
    });

    it('should track deletedPaths separately', () => {
      blackboard.set('ToDelete', { kind: 'value', value: 'x' });

      coordinator.begin();
      coordinator.applyCommand({ path: 'ToDelete', type: 'DELETE' } as DeleteCommand);
      coordinator.applyCommand({
        path: 'NewValue',
        type: 'SET_VALUE',
        payload: 'y',
      } as SetValueCommand);

      const changeSet = coordinator.commit();

      expect(changeSet.deletedPaths).toContain('ToDelete');
      expect(changeSet.changes['NewValue']).toBe('y');
      expect(changeSet.deletedPaths).not.toContain('NewValue');
    });
  });

  describe('concurrent dispatch protection', () => {
    it('should throw when applying command without active transaction', () => {
      expect(() => {
        coordinator.applyCommand({ path: 'X', type: 'SET_VALUE', payload: 1 } as SetValueCommand);
      }).toThrow('No active transaction');
    });

    it('should maintain isolation between transactions', () => {
      // First transaction
      coordinator.begin();
      coordinator.applyCommand({ path: 'A', type: 'SET_VALUE', payload: 1 } as SetValueCommand);
      coordinator.commit();

      // Second transaction
      coordinator.begin();
      coordinator.applyCommand({ path: 'B', type: 'SET_VALUE', payload: 2 } as SetValueCommand);
      coordinator.commit();

      expect(blackboard.get('A')).toEqual({ kind: 'value', value: 1 });
      expect(blackboard.get('B')).toEqual({ kind: 'value', value: 2 });
    });
  });
});
