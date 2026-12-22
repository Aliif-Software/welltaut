import { ValidationRuleName } from '@welltaut/core';
import type {
  AuthoringField,
  AuthoringSchema,
  WtEngine,
  WtSchema,
  WtTextResolver,
  WtValidation,
  ValidationSummary,
} from '@welltaut/core';
import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentType,
  type FormEvent,
  type ReactNode,
} from 'react';

import { WtFocusController, type FocusRequestResult } from '../focus-controller';
import {
  useWtEngineLifecycle,
  useWtEngineSubscription,
  type UseWtEngineOptions,
  type UseWtEngineResult,
} from '../use-wt-engine';
import type { UseWtFieldResult } from '../use-wt-field';

export type { WtTextResolver } from '@welltaut/core';
export type { FocusRequestResult } from '../focus-controller';

export interface WtCustomFieldRendererProps {
  path: string;
  field: UseWtFieldResult;
  engine: UseWtEngineResult;
  uiField?: AuthoringField;
  label?: string;
  hint?: string;
  type: string;
  options?: Array<{ label: string; value: string | number | boolean }>;
  disabled?: boolean;
  readOnly?: boolean;
  registerFocusTarget?: (element: HTMLElement | null) => () => void;
}

export type WtFieldRendererMap = Record<string, ComponentType<WtCustomFieldRendererProps>>;

export interface WtEngineContextValue {
  readonly engine: WtEngine;
  readonly validation: WtValidation;
  readonly resolveUiField: UseWtEngineResult['resolveUiField'];
  readonly renderers?: WtFieldRendererMap;
}

export const WtEngineContext = createContext<WtEngineContextValue | null>(null);

export function useWtEngineContext(): WtEngineContextValue | null {
  return useContext(WtEngineContext);
}

export const WtFormSubmitContext = createContext<boolean>(false);

export function useWtFormSubmitted(): boolean {
  return useContext(WtFormSubmitContext);
}

export const WtTextResolverContext = createContext<WtTextResolver | undefined>(undefined);

export function useWtTextResolver(): WtTextResolver | undefined {
  return useContext(WtTextResolverContext);
}

export interface WtFormContextValue {
  engine: UseWtEngineResult;
  renderers?: WtFieldRendererMap;
  submitted: boolean;
  requestFocus: (path: string) => FocusRequestResult;
  cancelFocusRequest: () => void;
  registerFocusTarget: (path: string, element: HTMLElement | null) => () => void;
  registerFieldMount?: (path: string) => () => void;
}

export const WtFormContext = createContext<WtFormContextValue | null>(null);

export function useWtFormContext(): WtFormContextValue | null {
  return useContext(WtFormContext);
}

export interface WtFormProps {
  schema: WtSchema | AuthoringSchema;
  options?: UseWtEngineOptions;
  renderers?: WtFieldRendererMap;
  /** Optional localized text resolver for labels, hints, validation errors, and option labels. */
  textResolver?: WtTextResolver;
  children: ((api: UseWtEngineResult) => ReactNode) | ReactNode;
  onValidSubmit: (api: UseWtEngineResult) => void | Promise<void>;
  onInvalidSubmit?: (api: UseWtEngineResult, summary: ValidationSummary) => void;
  className?: string;
}

function WtFormRenderProp({
  lifecycle,
  render,
}: {
  lifecycle: UseWtEngineResult;
  render: (api: UseWtEngineResult) => ReactNode;
}) {
  const subscribed = useWtEngineSubscription(lifecycle);
  return <>{render(subscribed)}</>;
}

/** Form shell that owns one useWtEngine instance and verifies validity before submitting. */
export function WtForm({
  schema,
  options,
  renderers,
  textResolver,
  children,
  onValidSubmit,
  onInvalidSubmit,
  className,
}: WtFormProps) {
  const api = useWtEngineLifecycle(schema, options);
  const mountedEngineRef = useRef<WtEngine | null>(null);
  const compileGenerationRef = useRef(0);
  // Create a distinct focus controller per engine generation so new-generation child refs
  // registering before subscribeFormLifecycle attaches are never rejected or cleared.
  const focusController = useMemo(() => {
    void api.engine;
    return new WtFocusController();
  }, [api.engine]);
  const requestFocus = useCallback(
    (path: string): FocusRequestResult => focusController.requestFocus(path),
    [focusController],
  );
  const cancelFocusRequest = useCallback(() => {
    focusController.cancelFocusRequest();
  }, [focusController]);
  const registerFocusTarget = useCallback(
    (path: string, element: HTMLElement | null): (() => void) =>
      focusController.registerTarget(path, element, api.engine),
    [focusController, api.engine],
  );
  const registerFieldMount = useCallback(
    (path: string): (() => void) => focusController.registerFieldMount(path, api.engine),
    [focusController, api.engine],
  );
  const subscribeFormLifecycle = useCallback(
    (onStoreChange: () => void) => {
      mountedEngineRef.current = api.engine;
      focusController.attach(api.engine, () => {
        compileGenerationRef.current += 1;
        submittingTokenRef.current = null;
        onStoreChange();
      });
      return () => {
        if (mountedEngineRef.current === api.engine) mountedEngineRef.current = null;
        submittingTokenRef.current = null;
        focusController.detach(api.engine);
      };
    },
    [api.engine, focusController],
  );
  const getCompileGeneration = useCallback(() => compileGenerationRef.current, []);
  const compileGeneration = useSyncExternalStore(subscribeFormLifecycle, getCompileGeneration, getCompileGeneration);
  const [submittedState, setSubmittedState] = useState<{
    readonly engine: WtEngine;
    readonly generation: number;
  } | null>(null);
  const submitted =
    submittedState !== null && submittedState.engine === api.engine && submittedState.generation === compileGeneration;
  const submittingTokenRef = useRef<{
    readonly engine: WtEngine;
    readonly generation: number;
    readonly id: number;
  } | null>(null);
  const submitSeqRef = useRef(0);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const activeEngine = api.engine;
    const generationAtStart = compileGenerationRef.current;
    const active = submittingTokenRef.current;
    if (active && active.engine === activeEngine && active.generation === generationAtStart) return;
    const token = { engine: activeEngine, generation: generationAtStart, id: ++submitSeqRef.current };
    submittingTokenRef.current = token;
    setSubmittedState({ engine: activeEngine, generation: generationAtStart });
    try {
      await api.validation.withValidationSummary((summary) => {
        if (
          mountedEngineRef.current !== activeEngine ||
          !activeEngine.isCompiled() ||
          compileGenerationRef.current !== generationAtStart ||
          submittingTokenRef.current !== token
        ) {
          return;
        }
        if (summary.ready) return onValidSubmit(api);

        for (const result of summary.results) {
          if (result.errors.some((error) => error.rule === ValidationRuleName.Draft)) {
            if (requestFocus(result.path) !== 'unavailable') break;
          }
        }
        onInvalidSubmit?.(api, summary);
      });
    } finally {
      if (submittingTokenRef.current === token) {
        submittingTokenRef.current = null;
      }
    }
  };

  const engineContextValue = useMemo<WtEngineContextValue>(
    () => ({
      engine: api.engine,
      validation: api.validation,
      resolveUiField: api.resolveUiField,
      ...(renderers ? { renderers } : {}),
    }),
    [api.engine, api.validation, api.resolveUiField, renderers],
  );
  const contextValue = useMemo<WtFormContextValue>(
    () => ({
      engine: api,
      submitted,
      requestFocus,
      cancelFocusRequest,
      registerFocusTarget,
      registerFieldMount,
      ...(renderers ? { renderers } : {}),
    }),
    [api, submitted, requestFocus, cancelFocusRequest, registerFocusTarget, registerFieldMount, renderers],
  );
  const renderedChildren =
    typeof children === 'function' ? <WtFormRenderProp lifecycle={api} render={children} /> : children;

  return (
    <WtEngineContext.Provider value={engineContextValue}>
      <WtTextResolverContext.Provider value={textResolver}>
        <WtFormSubmitContext.Provider value={submitted}>
          <WtFormContext.Provider value={contextValue}>
            <form className={className} onSubmit={handleSubmit} noValidate>
              {renderedChildren}
            </form>
          </WtFormContext.Provider>
        </WtFormSubmitContext.Provider>
      </WtTextResolverContext.Provider>
    </WtEngineContext.Provider>
  );
}
