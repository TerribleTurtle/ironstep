import { PresentationDriver } from '@terribleturtles/ironstep/runtime';
import { NullSwarmSoundEngine } from './game/audio/soundEngine.ts';
import { PixiNullSwarmRenderer } from './game/render/pixiRenderer.ts';
import { NullSwarmInputController } from './inputController.ts';
import { NullSwarmSessionController } from './sessionController.ts';
import { NullSwarmHud } from './ui/Hud.ts';

interface NullSwarmAudioProbe {
  readonly getState: () => 'uninitialized' | 'suspended' | 'running' | 'closed';
  readonly triggerProbeCue: () => boolean;
  readonly samplePeak: () => number;
}

declare global {
  interface Window {
    __nsAudioProbe?: NullSwarmAudioProbe;
  }
}

export function mountApp(mountEl: HTMLElement): () => void {
  let disposed = false;

  const sound = new NullSwarmSoundEngine();
  const worker = new Worker(new URL('./game/worker.ts', import.meta.url), {
    type: 'module',
  });

  const hud = new NullSwarmHud(mountEl, {
    onDeployStage: (stageLayout, seed) => session.deployStage(stageLayout, seed),
    onStagePickerCancel: () => session.syncSoloPauseState(),
    onPauseMenuOpenChange: (open) => session.handlePauseMenuOpenChange(open),
    onCrateDialogClose: () => session.syncSoloPauseState(),
    onReboot: () => {
      sound.unlock();
      input.triggerReboot();
    },
    onDash: () => {
      sound.unlock();
      input.triggerDash();
    },
    onTouchMoveMask: (moveMask) => input.setTouchMoveMask(moveMask),
    onTogglePause: () => session.togglePause(true),
    onToggleMute: () => session.toggleMute(),
    onToggleShake: () => session.toggleShake(),
    onToggleMouseSteer: () => session.toggleMouseSteer(),
    onCycleTheme: () => session.cycleTheme(),
    onOpenScorecard: () => session.openScorecard(),
    onResumeFromScorecard: () => session.syncSoloPauseState(),
    onRetrySameSeed: () => session.retrySameSeed(),
    onRestartSolo: () => session.restartSolo(),
    onExportReplay: () => session.exportCurrentReplay(),
    onVerifyReplayBytes: (bytes, filename) =>
      session.verifyReplayBytes(bytes, filename),
    onJoinRoom: (roomId, playerCount, stageLayout) =>
      session.joinRoom(roomId, playerCount, stageLayout),
    onInviteFriends: (roomId, playerCount, stageLayout, seed) =>
      session.inviteFriends(roomId, playerCount, stageLayout, seed),
    onLobbyConfigChange: (config) => session.sendLobbyConfig(config),
    onLobbyReadyToggle: (ready) => session.sendLobbyReady(ready),
    onLobbyStart: () => session.sendLobbyStart(),
    onLeaveLobby: () => session.leaveLobby(),
    onReturnToLobby: () => session.returnToLobby(),
    onLeaveRoom: () => session.leaveRoom(),
    onToggleP2p: (enabled) => session.toggleP2p(enabled),
    onRewindSafeSpot: (tick) => session.rewindSafeSpot(tick),
    onExportDiagnostics: () => session.exportCurrentDiagnostics(),
    onPickDraft: (choice) => session.submitDraftPick(choice),
  });

  const renderer = new PixiNullSwarmRenderer(hud.stageEl);
  void renderer.whenReady().catch((err: unknown) => {
    if (disposed) return;
    const message = err instanceof Error ? err.message : String(err);
    console.error('Renderer initialization error:', err);
    hud.setStatusMessage(`Renderer error: ${message}`);
  });

  window.__nsAudioProbe = {
    getState: () => sound.getBackendState(),
    triggerProbeCue: () => sound.play('draft_pick'),
    samplePeak: () => sound.sampleOutputPeak(),
  };

  const input: NullSwarmInputController = new NullSwarmInputController({
    stageEl: hud.stageEl,
    unlockAudio: () => sound.unlock(),
    onToggleMute: () => session.toggleMute(),
    resetTouchControls: () => hud.touchControls.reset(),
    isAnyModalOpen: () => hud.isAnyModalOpen(),
    isBlockingModalOpen: () =>
      hud.scorecardDialog.isOpen() ||
      hud.isStagePickerOpen() ||
      hud.isPauseMenuOpen() ||
      hud.isCrateRevealOpen(),
    isSoloDraftOpen: () => hud.isSoloDraftOpen(),
    isPaused: () => session.isPaused(),
    isCoopActive: () => session.isCoopActive(),
    isInCoopLobby: () => session.isInCoopLobby(),
    isCoopConnected: () => session.isCoopConnected(),
    onOpenPauseMenu: () => hud.openPauseMenu(false),
    onTogglePause: () => session.togglePause(false),
    onSubmitDraftPick: (choice) => session.submitDraftPick(choice),
    onSendCoopInputByte: (byte) => session.sendCoopInputByte(byte),
    onEnqueueSoloInputByte: (byte) => session.enqueueSoloInputByte(byte),
  });

  const session: NullSwarmSessionController = new NullSwarmSessionController({
    worker,
    hud,
    renderer,
    sound,
    input,
  });

  input.attach();
  session.boot();

  const presentationDriver = new PresentationDriver({
    source: session.host,
    onRender: (frame, alpha) => {
      renderer.render(frame, alpha);
    },
    onRenderError: (err) => {
      const message = err instanceof Error ? err.message : String(err);
      console.error('Render loop error:', err);
      hud.setStatusMessage(`Renderer error: ${message}`);
    },
  });
  presentationDriver.start();

  const cleanup = (): void => {
    if (disposed) return;
    disposed = true;
    presentationDriver.dispose();
    input.dispose();
    delete window.__nsAudioProbe;
    hud.dispose();
    sound.dispose();
    session.dispose();
    renderer.dispose();
  };

  session.host.bindHmrDispose(import.meta.hot);
  import.meta.hot?.dispose(cleanup);

  return cleanup;
}

const rootEl = document.getElementById('app');
if (rootEl !== null) {
  mountApp(rootEl);
}
