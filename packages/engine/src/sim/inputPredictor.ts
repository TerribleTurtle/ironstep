import type { BaseSimCommand } from './types.ts';

const EMPTY_PREDICTED_COMMANDS: readonly never[] = Object.freeze([]);

export type CommandPayloadComparator<TCmd extends BaseSimCommand> = (
  a: TCmd,
  b: TCmd,
) => boolean;

function shallowCommandPayloadEqual<TCmd extends BaseSimCommand>(
  a: TCmd,
  b: TCmd,
): boolean {
  let aExtraKeys = 0;
  // eslint-disable-next-line no-restricted-syntax -- order-independent equality check avoids Object.keys allocation on rollback hot path
  for (const key in a) {
    if (!Object.prototype.hasOwnProperty.call(a, key)) continue;
    if (key === 'tick' || key === 'seq' || key === 'playerId' || key === 'kind') {
      continue;
    }
    const valA = a[key];
    if (valA === undefined) continue;
    aExtraKeys += 1;
    if (b[key] !== valA) {
      return false;
    }
  }

  let bExtraKeys = 0;
  // eslint-disable-next-line no-restricted-syntax -- order-independent key count avoids Object.keys allocation on rollback hot path
  for (const key in b) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) continue;
    if (key === 'tick' || key === 'seq' || key === 'playerId' || key === 'kind') {
      continue;
    }
    if (b[key] === undefined) continue;
    bExtraKeys += 1;
  }

  return aExtraKeys === bExtraKeys;
}

/**
 * Compare two simulation commands for rollback prediction equivalence,
 * intentionally ignoring `tick` and `seq` (which may shift across server stamping)
 * while verifying `playerId`, `kind`, and all payload fields.
 */
export function commandsEqual<TCmd extends BaseSimCommand>(
  a: TCmd,
  b: TCmd,
  payloadEqual?: CommandPayloadComparator<TCmd>,
): boolean {
  if (a === b) return true;
  if ((a.playerId >>> 0) !== (b.playerId >>> 0)) return false;
  if ((a.kind >>> 0) !== (b.kind >>> 0)) return false;
  if (payloadEqual !== undefined) {
    return payloadEqual(a, b);
  }
  return shallowCommandPayloadEqual(a, b);
}

/** Element-wise prediction equivalence check for two command lists. */
export function commandListsEqual<TCmd extends BaseSimCommand>(
  predicted: readonly TCmd[],
  authoritative: readonly TCmd[],
  payloadEqual?: CommandPayloadComparator<TCmd>,
): boolean {
  if (predicted.length !== authoritative.length) {
    return false;
  }
  for (let i = 0; i < predicted.length; i += 1) {
    const a = predicted[i];
    const b = authoritative[i];
    if (a === undefined || b === undefined) {
      return false;
    }
    if (!commandsEqual(a, b, payloadEqual)) {
      return false;
    }
  }
  return true;
}

/**
 * Pluggable remote-input prediction strategy for rollback netcode.
 * Injected in Worker runtime options (never sent across `postMessage`).
 */
export interface InputPredictor<TCmd extends BaseSimCommand> {
  /**
   * Predict commands for `playerId` at `targetTick` given that player's most recent
   * authoritative commands (`lastConfirmedCommands`, from `lastConfirmedTick`, or `-1` if none).
   */
  predictForPlayer(
    playerId: number,
    targetTick: number,
    lastConfirmedCommands: readonly TCmd[],
    lastConfirmedTick: number,
  ): readonly TCmd[];
  /** Optional notification when authoritative commands for `playerId` arrive at `tick`. */
  onAuthoritativeTick?(
    playerId: number,
    tick: number,
    commands: readonly TCmd[],
  ): void;
  /** Optional hook to clear any internal predictor state on session init or reset. */
  reset?(): void;
}

/**
 * Default conservative predictor that assumes remote peers issue no commands
 * on unconfirmed ticks (ideal for discrete click/action games).
 */
export class EmptyInputPredictor<TCmd extends BaseSimCommand>
  implements InputPredictor<TCmd>
{
  public predictForPlayer(
    _playerId: number,
    _targetTick: number,
    _lastConfirmedCommands: readonly TCmd[],
    _lastConfirmedTick: number,
  ): readonly TCmd[] {
    return EMPTY_PREDICTED_COMMANDS;
  }
}

export interface RepeatLastCommandPredictorOptions<TCmd extends BaseSimCommand> {
  /**
   * Optional callback to strip one-shot edge inputs before repeating a command.
   * Return `null` to omit a pure edge command from prediction.
   */
  readonly stripEdges?: (command: TCmd, targetTick: number) => TCmd | null;
  /**
   * Optional maximum number of ticks past `lastConfirmedTick` to keep repeating
   * before falling back to empty prediction (`undefined` or `<= 0` = unlimited).
   */
  readonly maxRepeatTicks?: number;
}

/**
 * Predictor for continuous-input games (action, platformers, brawlers) that repeats
 * a peer's last confirmed commands with updated `tick` and optional edge-bit stripping.
 */
export class RepeatLastCommandPredictor<TCmd extends BaseSimCommand>
  implements InputPredictor<TCmd>
{
  private readonly stripEdges:
    | ((command: TCmd, targetTick: number) => TCmd | null)
    | undefined;
  private readonly maxRepeatTicks: number;

  public constructor(options: RepeatLastCommandPredictorOptions<TCmd> = {}) {
    this.stripEdges = options.stripEdges;
    this.maxRepeatTicks =
      options.maxRepeatTicks !== undefined && options.maxRepeatTicks > 0
        ? Math.trunc(options.maxRepeatTicks)
        : 0;
  }

  public predictForPlayer(
    _playerId: number,
    targetTick: number,
    lastConfirmedCommands: readonly TCmd[],
    lastConfirmedTick: number,
  ): readonly TCmd[] {
    if (lastConfirmedCommands.length === 0) {
      return EMPTY_PREDICTED_COMMANDS;
    }
    const uTick = targetTick >>> 0;
    if (
      this.maxRepeatTicks > 0 &&
      lastConfirmedTick >= 0 &&
      uTick - (lastConfirmedTick >>> 0) > this.maxRepeatTicks
    ) {
      return EMPTY_PREDICTED_COMMANDS;
    }

    const out: TCmd[] = [];
    for (let i = 0; i < lastConfirmedCommands.length; i += 1) {
      const cmd = lastConfirmedCommands[i];
      if (cmd === undefined) continue;
      if (this.stripEdges !== undefined) {
        const stripped = this.stripEdges(cmd, uTick);
        if (stripped === null) continue;
        out.push(
          stripped.tick === uTick ? stripped : { ...stripped, tick: uTick },
        );
      } else {
        out.push({ ...cmd, tick: uTick });
      }
    }
    return out.length === 0 ? EMPTY_PREDICTED_COMMANDS : out;
  }
}
