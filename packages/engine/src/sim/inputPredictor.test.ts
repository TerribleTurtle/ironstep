import { describe, expect, it } from 'vitest';
import {
  EmptyInputPredictor,
  RepeatLastCommandPredictor,
  commandListsEqual,
  commandsEqual,
} from './index.ts';
import type { BaseSimCommand } from './index.ts';

interface TestCmd extends BaseSimCommand {
  readonly mask: number;
  readonly arg?: number;
}

function makeCmd(
  tick: number,
  seq: number,
  playerId: number,
  kind: number,
  mask: number,
  arg?: number,
): TestCmd {
  return arg === undefined
    ? { tick, seq, playerId, kind, mask }
    : { tick, seq, playerId, kind, mask, arg };
}

describe('commandsEqual & commandListsEqual', () => {
  it('ignores tick and seq while checking playerId, kind, and payload fields', () => {
    const a = makeCmd(10, 0, 1, 2, 0x0f);
    const b = makeCmd(11, 7, 1, 2, 0x0f);
    expect(commandsEqual(a, b)).toBe(true);

    expect(commandsEqual(a, makeCmd(10, 0, 2, 2, 0x0f))).toBe(false);
    expect(commandsEqual(a, makeCmd(10, 0, 1, 3, 0x0f))).toBe(false);
    expect(commandsEqual(a, makeCmd(10, 0, 1, 2, 0x0e))).toBe(false);
    expect(commandsEqual(a, makeCmd(10, 0, 1, 2, 0x0f, 5))).toBe(false);
    expect(commandsEqual(makeCmd(10, 0, 1, 2, 0x0f, undefined), a)).toBe(true);
  });

  it('supports custom payload comparators', () => {
    const a = makeCmd(1, 0, 1, 1, 0x15);
    const b = makeCmd(2, 3, 1, 1, 0x05);
    // Compare only lower 4 bits (held mask), ignoring upper edge bits
    const heldOnly = (x: TestCmd, y: TestCmd): boolean => (x.mask & 0x0f) === (y.mask & 0x0f);
    expect(commandsEqual(a, b, heldOnly)).toBe(true);
    expect(commandsEqual(a, makeCmd(2, 3, 1, 1, 0x04), heldOnly)).toBe(false);
  });

  it('compares command lists element-by-element', () => {
    const pred = [makeCmd(5, 0, 1, 1, 0x03), makeCmd(5, 1, 2, 1, 0x0c)];
    const auth = [makeCmd(6, 9, 1, 1, 0x03), makeCmd(6, 10, 2, 1, 0x0c)];
    expect(commandListsEqual(pred, auth)).toBe(true);
    expect(commandListsEqual(pred, [auth[0]!])).toBe(false);
    expect(commandListsEqual(pred, [auth[0]!, makeCmd(6, 10, 2, 1, 0x01)])).toBe(false);
  });
});

describe('InputPredictor implementations', () => {
  it('EmptyInputPredictor always returns an empty command list', () => {
    const predictor = new EmptyInputPredictor<TestCmd>();
    const last = [makeCmd(10, 0, 1, 1, 0x0f)];
    const predicted = predictor.predictForPlayer(1, 11, last, 10);
    expect(predicted).toEqual([]);
  });

  it('RepeatLastCommandPredictor repeats last confirmed commands with updated targetTick', () => {
    const predictor = new RepeatLastCommandPredictor<TestCmd>();
    const last = [makeCmd(10, 2, 2, 1, 0x09)];

    const predicted = predictor.predictForPlayer(2, 12, last, 10);
    expect(predicted).toHaveLength(1);
    expect(predicted[0]).toEqual({ tick: 12, seq: 2, playerId: 2, kind: 1, mask: 0x09 });
    expect(last[0]?.tick).toBe(10); // Must not mutate input
  });

  it('RepeatLastCommandPredictor supports edge-stripping callback and suppresses null entries', () => {
    const HELD_MASK = 0x0f;
    const predictor = new RepeatLastCommandPredictor<TestCmd>({
      stripEdges: (cmd, targetTick) => {
        const heldOnly = cmd.mask & HELD_MASK;
        if (heldOnly === 0) return null;
        return { ...cmd, tick: targetTick, mask: heldOnly };
      },
    });

    // Pure edge input (0x10) should be suppressed
    const edgeOnly = [makeCmd(10, 0, 1, 1, 0x10)];
    expect(predictor.predictForPlayer(1, 11, edgeOnly, 10)).toEqual([]);

    // Held + edge input (0x35) should repeat held bits (0x05) only
    const heldAndEdge = [makeCmd(10, 0, 1, 1, 0x35)];
    expect(predictor.predictForPlayer(1, 11, heldAndEdge, 10)).toEqual([
      { tick: 11, seq: 0, playerId: 1, kind: 1, mask: 0x05 },
    ]);
  });

  it('RepeatLastCommandPredictor respects maxRepeatTicks cutoff', () => {
    const predictor = new RepeatLastCommandPredictor<TestCmd>({ maxRepeatTicks: 3 });
    const last = [makeCmd(10, 0, 1, 1, 0x01)];

    expect(predictor.predictForPlayer(1, 13, last, 10)).toHaveLength(1);
    expect(predictor.predictForPlayer(1, 14, last, 10)).toEqual([]);
  });
});
