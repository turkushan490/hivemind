// Loop guard: watches streamed model text (and agent tool calls) and says when it repeats itself, so the stream can be
// stopped and feedback sent back. Stub until the loop-guard track lands.

export interface LoopVerdict {
  loop: boolean;
  /** Short feedback for the person / the calling agent, e.g. 'repeated "…" 3×'. */
  note?: string;
}

export class LoopGuard {
  /** Feed the next streamed piece of text. */
  push(_text: string): LoopVerdict {
    return { loop: false };
  }
  /** Feed a tool call (name + arguments); the same call too often in a row is a loop. */
  tool(_name: string, _args: unknown): LoopVerdict {
    return { loop: false };
  }
}
