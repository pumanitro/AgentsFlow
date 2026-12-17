import { useEffect, useState } from 'react';
import { api } from '../lib/ipc';
import { useUIState } from '../lib/ui-state';
import { readConfirmed, saveConfirmed } from '../../shared/confirmed-toggle';

interface Props {
  onClose: () => void;
}

// One row of the settings list: a label with a one-line explanation, and a
// switch. Kept as a component so the next preference is one more line here.
function ToggleRow({ label, hint, checked, onChange }: { label: string; hint: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="flex items-center justify-between gap-4 px-5 py-3 border-b border-border last:border-b-0 cursor-pointer hover:bg-panel2/60">
      <span className="min-w-0">
        <span className="block text-sm text-text">{label}</span>
        <span className="block text-xs text-muted mt-0.5">{hint}</span>
      </span>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        onClick={() => onChange(!checked)}
        className={`shrink-0 relative w-9 h-5 rounded-full border transition-colors ${checked ? 'bg-accent border-accent' : 'bg-panel2 border-border'}`}
      >
        <span className={`absolute top-0.5 w-4 h-4 rounded-full bg-bg shadow transition-transform ${checked ? 'translate-x-[18px]' : 'translate-x-0.5'}`} />
      </button>
    </label>
  );
}

/**
 * App preferences (UI ones, plus the global Auto-yes the Keeper reads). Lives in the ☰ menu
 * beside the MCP server modal and follows its shape: a dimmed backdrop, Escape
 * or a click outside closes it, nothing here needs the main process.
 */
export default function SettingsModal({ onClose }: Props) {
  const [showProviderIcon, setShowProviderIcon] = useUIState('showProviderIcon');
  // Global Auto-yes lives in the main process (the Keeper reads it), not UI state.
  const [autoApprove, setAutoApprove] = useState(false);
  // The switch only ever shows what the main process confirmed it saved.
  const autoApproveBridge = () => {
    const a = api();
    const read = a.getAutoApprove ? () => a.getAutoApprove!() : undefined;
    const save = a.setAutoApprove ? (on: boolean) => a.setAutoApprove!(on) : undefined;
    return { read, save };
  };
  useEffect(() => {
    let mounted = true;
    void readConfirmed(autoApproveBridge().read).then((v) => { if (v !== null && mounted) setAutoApprove(v); });
    return () => { mounted = false; };
  }, []);
  // "Don't turn off PC": main process keeps the Mac awake; on by default.
  const [keepAwake, setKeepAwakeShown] = useState(true);
  const keepAwakeBridge = () => {
    const a = api();
    const read = a.getKeepAwake ? () => a.getKeepAwake!() : undefined;
    const save = a.setKeepAwake ? (on: boolean) => a.setKeepAwake!(on) : undefined;
    return { read, save };
  };
  useEffect(() => {
    let mounted = true;
    void readConfirmed(keepAwakeBridge().read).then((v) => { if (v !== null && mounted) setKeepAwakeShown(v); });
    return () => { mounted = false; };
  }, []);
  const onKeepAwakeChange = (v: boolean) => {
    const before = keepAwake;
    setKeepAwakeShown(v);
    const { read, save } = keepAwakeBridge();
    void saveConfirmed(before, v, save, read).then((r) => {
      setKeepAwakeShown(r.value);
      if (!r.saved) console.warn("Don't turn off PC setting was not saved. Restart Peers Flow and switch it again.");
    });
  };
  const onAutoApproveChange = (v: boolean) => {
    const before = autoApprove;
    setAutoApprove(v);
    const { read, save } = autoApproveBridge();
    void saveConfirmed(before, v, save, read).then((r) => {
      setAutoApprove(r.value);
      if (!r.saved) console.warn('Auto-yes setting was not saved. Restart Peers Flow and switch it again.');
    });
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-6"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md bg-panel border border-border rounded-xl shadow-2xl flex flex-col overflow-hidden"
      >
        <header className="shrink-0 px-5 py-3 border-b border-border flex items-center justify-between">
          <div className="text-sm font-semibold text-text flex items-center gap-2">
            <span className="text-accent" aria-hidden>⚙</span>
            Settings
          </div>
          <button
            onClick={onClose}
            className="text-muted hover:text-text px-2 py-1 rounded hover:bg-panel2"
            aria-label="Close settings"
          >✕</button>
        </header>
        <div className="flex flex-col">
          <ToggleRow
            label="Show model icon per chat"
            hint="The Claude / Codex mark before the peer name on every conversation row."
            checked={showProviderIcon}
            onChange={setShowProviderIcon}
          />
          <ToggleRow
            label="Auto-yes to permission prompts"
            hint="Every chat: “Do you want to proceed?” is answered Yes automatically within ~30 s. Questions the agent asks you still wait."
            checked={autoApprove}
            onChange={onAutoApproveChange}
          />
          <ToggleRow
            label="Don't turn off PC"
            hint="Keeps this Mac awake (no idle sleep of the display, disk or system) while Peers Flow runs, so it can act as a server. Turn off to let it sleep normally."
            checked={keepAwake}
            onChange={onKeepAwakeChange}
          />
        </div>
      </div>
    </div>
  );
}
