/**
 * Accessible toggletip & hint-popover wiring following Modern Web Guidance:
 * - Native `popover="hint"` + `interestfor` + `popovertarget="id"` (`popovertargetaction="show"`).
 * - Upfront ARIA wiring (`role="tooltip"`, `aria-expanded` synced via capturing `toggle` listener).
 * - Capturing `beforetoggle` fallback from `popover="hint"` to `popover="auto"` where `hint` is unsupported.
 * - Zero-dependency hover/focus progressive fallback when native `interestfor` is unavailable.
 */

function getAccessibleName(el: HTMLElement): string {
  const labelledBy = el.getAttribute('aria-labelledby');
  if (labelledBy !== null && labelledBy.trim() !== '') {
    const parts = labelledBy
      .trim()
      .split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent?.trim() ?? '')
      .filter((s) => s.length > 0);
    if (parts.length > 0) {
      return parts.join(' ').replace(/\s+/g, ' ');
    }
  }
  const ariaLabel = el.getAttribute('aria-label');
  if (ariaLabel !== null && ariaLabel.trim() !== '') {
    return ariaLabel.trim().replace(/\s+/g, ' ');
  }
  const text = el.textContent?.trim() ?? '';
  if (text.length > 0) {
    return text.replace(/\s+/g, ' ');
  }
  return (el.getAttribute('title') ?? '').trim().replace(/\s+/g, ' ');
}

function supportsHintPopover(): boolean {
  const probe = document.createElement('div');
  if (!('popover' in probe)) return false;
  probe.setAttribute('popover', 'hint');
  return probe.popover === 'hint';
}

function supportsNativeInterest(): boolean {
  return 'interestForElement' in HTMLButtonElement.prototype;
}

export interface ToggletipController {
  readonly scan: (root?: ParentNode) => void;
  readonly dispose: () => void;
}

interface ShowPopoverWithSource {
  showPopover(options?: { readonly source?: HTMLElement }): void;
}

function showPopoverAnchored(target: HTMLElement, source: HTMLElement): void {
  const host: ShowPopoverWithSource = target;
  try {
    host.showPopover({ source });
  } catch {
    target.showPopover();
  }
}

export function initToggletips(root: ParentNode = document): ToggletipController {
  const ownedTriggers = new Set<HTMLElement>();
  const fallbackCleanups: Array<() => void> = [];
  const hasPopoverApi = 'popover' in HTMLElement.prototype;
  const hasHintPopover = supportsHintPopover();
  const hasNativeInterest = supportsNativeInterest();

  const wireFallbackHover = (trigger: HTMLElement, target: HTMLElement): void => {
    let closeTimer: number | null = null;
    const cancelClose = (): void => {
      if (closeTimer !== null) {
        window.clearTimeout(closeTimer);
        closeTimer = null;
      }
    };
    const show = (): void => {
      cancelClose();
      if (!hasPopoverApi) return;
      try {
        if (!target.matches(':popover-open')) {
          showPopoverAnchored(target, trigger);
        }
      } catch {
        // Ignore if already open or detached
      }
    };
    const scheduleHide = (): void => {
      cancelClose();
      closeTimer = window.setTimeout(() => {
        closeTimer = null;
        if (!hasPopoverApi) return;
        try {
          if (target.matches(':popover-open')) {
            target.hidePopover();
          }
        } catch {
          // Ignore if already closed
        }
      }, 150);
    };

    trigger.addEventListener('mouseenter', show);
    trigger.addEventListener('mouseleave', scheduleHide);
    trigger.addEventListener('focusin', show);
    trigger.addEventListener('focusout', scheduleHide);
    target.addEventListener('mouseenter', cancelClose);
    target.addEventListener('mouseleave', scheduleHide);

    fallbackCleanups.push(() => {
      cancelClose();
      delete trigger.dataset['tipBound'];
      trigger.removeEventListener('mouseenter', show);
      trigger.removeEventListener('mouseleave', scheduleHide);
      trigger.removeEventListener('focusin', show);
      trigger.removeEventListener('focusout', scheduleHide);
      target.removeEventListener('mouseenter', cancelClose);
      target.removeEventListener('mouseleave', scheduleHide);
    });
  };

  const scan = (scope: ParentNode = document): void => {
    const triggers = scope.querySelectorAll<HTMLElement>('[interestfor]');
    for (let i = 0; i < triggers.length; i += 1) {
      const trigger = triggers[i];
      if (trigger === undefined) continue;
      const targetId = trigger.getAttribute('interestfor');
      if (targetId === null || targetId === '') continue;
      const target = document.getElementById(targetId);
      if (target === null || target.getAttribute('popover') !== 'hint') continue;

      const hintText = (target.textContent ?? '').trim().replace(/\s+/g, ' ');
      const triggerName = getAccessibleName(trigger);
      if (hintText !== '' && hintText !== triggerName) {
        if (!target.hasAttribute('role')) {
          target.setAttribute('role', 'tooltip');
        }
        if (triggerName === '') {
          if (!trigger.hasAttribute('aria-labelledby')) {
            trigger.setAttribute('aria-labelledby', targetId);
          }
        } else {
          const activatesHint =
            trigger.getAttribute('popovertarget') === targetId ||
            trigger.getAttribute('commandfor') === targetId;
          if (activatesHint) {
            if (!trigger.hasAttribute('aria-expanded')) {
              const isOpen = hasPopoverApi && target.matches(':popover-open');
              trigger.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
              ownedTriggers.add(trigger);
            }
          } else if (!trigger.hasAttribute('aria-describedby')) {
            trigger.setAttribute('aria-describedby', targetId);
          }
        }
      }

      if (!hasNativeInterest && trigger.dataset['tipBound'] !== '1') {
        trigger.dataset['tipBound'] = '1';
        wireFallbackHover(trigger, target);
      }
    }
  };

  const onToggle = (ev: Event): void => {
    const target = ev.target;
    if (!(target instanceof HTMLElement) || target.id === '') return;
    if (target.getAttribute('popover') === null) return;
    const isOpen = hasPopoverApi && target.matches(':popover-open');
    const escapedId = CSS.escape(target.id);
    const matches = document.querySelectorAll<HTMLElement>(`[interestfor="${escapedId}"]`);
    for (let i = 0; i < matches.length; i += 1) {
      const trigger = matches[i];
      if (trigger !== undefined && ownedTriggers.has(trigger)) {
        trigger.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
      }
    }
  };

function hasNewState(ev: Event): ev is Event & { readonly newState: string } {
  return 'newState' in ev && typeof ev.newState === 'string';
}

  const onBeforeToggle = (ev: Event): void => {
    if (hasHintPopover || !hasPopoverApi) return;
    const target = ev.target;
    if (!(target instanceof HTMLElement) || target.id === '') return;
    if (target.getAttribute('popover') !== 'hint') return;
    const newState = hasNewState(ev) ? ev.newState : '';
    if (newState !== 'open') return;
    const escapedId = CSS.escape(target.id);
    if (document.querySelector(`[popovertarget="${escapedId}"]`) !== null) {
      target.popover = 'auto';
    }
  };

  document.addEventListener('toggle', onToggle, true);
  if (!hasHintPopover && hasPopoverApi) {
    document.addEventListener('beforetoggle', onBeforeToggle, true);
  }
  scan(root);

  return {
    scan,
    dispose(): void {
      document.removeEventListener('toggle', onToggle, true);
      document.removeEventListener('beforetoggle', onBeforeToggle, true);
      for (const trigger of ownedTriggers) {
        trigger.removeAttribute('aria-expanded');
      }
      ownedTriggers.clear();
      for (let i = 0; i < fallbackCleanups.length; i += 1) {
        fallbackCleanups[i]?.();
      }
      fallbackCleanups.length = 0;
    },
  };
}
