import type { EvaluationTraceEvent, WtEngine, WtValidation } from '@welltaut/core';
import type { ReactNode } from 'react';

export interface DemoProps {
  active?: boolean;
  lesson?: number;
  onLesson?: (index: number) => void;
  onTrace?: (event: EvaluationTraceEvent) => void;
  renderTools?: (engine: WtEngine, validation: WtValidation) => ReactNode;
  playgroundUrl?: string;
}
