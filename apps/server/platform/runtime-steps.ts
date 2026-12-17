import type { SchemaStep } from './runtime-step-schema.ts';
/**
 * A runtime step is a digest-checked install that an object runs at its own start (no numbered migration). An object lists its steps
 * once, in order, and installs them with one call; the step's own engine keeps its upgrade policy (what it creates, what it accepts
 * as already installed, which STOP code it raises).
 */
export interface RuntimeStep<Target, Context> {
  /** The engine's exported function. Its name is the step's name (the registry test finds every engine by it). */
  readonly engine: (...args: never[]) => unknown;
  /** Runs the engine for this start of the object. */
  readonly run: (target: Target, context: Context) => void;
  /** Absent: the step always runs. A step that only applies to some databases or deployments says which here. */
  readonly when?: (target: Target, context: Context) => boolean;
  /** The marker-guarded schema the engine installs, as declared with `defineStep`. Absent: the engine keeps no schema of this kind (it has its own rules, or no tables). */
  readonly schema?: readonly SchemaStep[];
}

/** Runs the steps in the order given, each once, and answers the names of the steps that ran (a step whose `when` is false is not one). */
export function installRuntimeSteps<Target, Context>(
  steps: readonly RuntimeStep<Target, Context>[],
  target: Target,
  context: Context,
): string[] {
  const ran: string[] = [];
  for (const step of steps) {
    if (step.when && !step.when(target, context)) continue;
    step.run(target, context);
    ran.push(step.engine.name);
  }
  return ran;
}
