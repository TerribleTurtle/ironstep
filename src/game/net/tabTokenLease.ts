import {
  DEFAULT_TAB_PROBE_TIMEOUT_MS,
  TabTokenLease as EngineTabTokenLease,
  fingerprintRoomToken,
  generateTabId,
} from '../../engine/net/tabTokenLease.ts';
import type {
  CreateTabChannelFn,
  TabBroadcastChannel,
  TabTokenLeaseOptions,
} from '../../engine/net/tabTokenLease.ts';

export {
  DEFAULT_TAB_PROBE_TIMEOUT_MS,
  fingerprintRoomToken,
  generateTabId,
};
export type {
  CreateTabChannelFn,
  TabBroadcastChannel,
  TabTokenLeaseOptions,
};

export const TAB_SESSION_CHANNEL_NAME = 'pylonfall.room.tabs.v1' as const;
export const TAB_SESSION_MESSAGE_PREFIX = 'pf' as const;

export class TabTokenLease extends EngineTabTokenLease {
  public constructor(options: TabTokenLeaseOptions = {}) {
    super({
      ...options,
      channelName: options.channelName ?? TAB_SESSION_CHANNEL_NAME,
      messagePrefix: options.messagePrefix ?? TAB_SESSION_MESSAGE_PREFIX,
    });
  }
}
