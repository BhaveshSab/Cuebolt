import { abortableDelay } from '../src/engine/async';
import type { ModelAdapter, ModelEvent, ModelInput } from '../src/engine/types';

/** Transport-only model: emits a non-spatial command and can never click a real target. */
export class DryRunModel implements ModelAdapter {
  private sequence = 0;

  async *stream(input: ModelInput): AsyncGenerator<ModelEvent> {
    await abortableDelay(40, input.signal);
    const id = `dry-run-${++this.sequence}`;
    yield { type: 'delta', commandId: id, delta: '{"type":"wait"}' };
    yield {
      type: 'command',
      command: {
        id,
        type: 'wait',
        text: '5',
        label: `Dry-run command for “${input.intent.text.slice(0, 60)}”`,
        frameSensitive: false,
      },
    };
    yield { type: 'done' };
  }
}
