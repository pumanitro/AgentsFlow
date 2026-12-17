// A settings switch that only shows what the main process confirmed it saved.
export type SaveSetting = (on: boolean) => Promise<boolean>;
export type ReadSetting = () => Promise<boolean>;
export interface ConfirmedToggle { value: boolean; saved: boolean }

export async function readConfirmed(read: ReadSetting | undefined): Promise<boolean | null> {
  if (!read) return null;
  try { return (await read()) === true; } catch { return null; }
}

export async function saveConfirmed(shown: boolean, wanted: boolean, save: SaveSetting | undefined, read?: ReadSetting): Promise<ConfirmedToggle> {
  if (!save) return { value: shown, saved: false };
  try {
    const r = (await save(wanted)) === true;
    return { value: r, saved: r === wanted };
  } catch {
    const x = await readConfirmed(read);
    return { value: x === null ? shown : x, saved: false };
  }
}
