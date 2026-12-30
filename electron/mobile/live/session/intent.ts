// What a few words mean while Claude is still busy with the previous request.
// Deliberately small: only plain stop words end running work, everything else waits its turn.

const words = (s: string): string[] => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

const LISTENING = new Set([
  'aha', 'mhm', 'mm', 'hmm', 'yhm', 'uhm', 'no', 'dobra', 'dobrze', 'okej', 'okay', 'ok', 'oke', 'tak', 'jasne', 'super', 'rozumiem', 'spoko',
  'yes', 'yeah', 'yep', 'right', 'sure', 'uh', 'huh', 'i', 'see', 'good', 'fine', 'great',
]);
const LISTENING_MAX_WORDS = 8;

const STOP = [
  'stop', 'przestań', 'przerwij', 'anuluj', 'nieważne', 'nie ważne', 'zostaw to', 'zapomnij', 'nie szukaj', 'nie sprawdzaj', 'nie rób', 'nie to', 'nie o to',
  'cancel', 'abort', 'never mind', 'nevermind', 'forget it', 'forget that', 'not that',
].map((s) => s.split(' '));
/** "Stop" counts at the start of what was said, not in the middle of a story about a bus stop. */
const STOP_WITHIN_WORDS = 3;

/** "Mhm", "aha, dobra": the user is listening, nothing is asked. */
export function isListeningSound(said: string): boolean {
  const w = words(said);
  return w.length > 0 && w.length <= LISTENING_MAX_WORDS && w.every((x) => LISTENING.has(x));
}

/** The user wants the running work to end. */
export function isStop(said: string): boolean {
  const w = words(said);
  return STOP.some((s) => w.slice(0, STOP_WITHIN_WORDS).some((_, i) => s.every((x, k) => w[i + k] === x)));
}

// Words that silence LISA's voice as soon as they are heard. Narrower than STOP: these act without a request behind them.
const HUSH = ['stop', 'przestań', 'przerwij', 'cicho', 'zamilknij', 'be quiet', 'shut up'].map((s) => s.split(' '));
/** These begin ordinary sentences too ("wystarczy, że sprawdzisz"), so they count only when nothing follows. */
const HUSH_ALONE = new Set(['wystarczy', 'cisza', 'enough', 'quiet']);
const HUSH_WITHIN_WORDS = 3;
const HUSH_FILLER = new Set(['no', 'już', 'dobra', 'okej', 'ok', 'lisa', 'proszę', 'please']);

/** "Stop", "no przestań", "czekaj. Stop!": the beginning of a sentence or clause, not "the bus has one stop". */
export function isHush(said: string): boolean {
  return said.split(/[.,!?…;:]+/).some((clause) => {
    const w = words(clause);
    return HUSH.some((h) => w.slice(0, HUSH_WITHIN_WORDS).some((_, i) =>
      h.every((x, k) => w[i + k] === x) && w.slice(0, i).every((x) => HUSH_FILLER.has(x))));
  });
}

/** "Wystarczy." and nothing after it. Ask only when the user has paused. */
export function isHushAlone(said: string): boolean {
  if (/[,…]\s*$/.test(said)) return false;
  const w = words(said.split(/[.,!?…;:]+/).filter((c) => c.trim()).at(-1) ?? '');
  return HUSH_ALONE.has(w.at(-1) ?? '') && w.slice(0, -1).every((x) => HUSH_FILLER.has(x));
}

/** Nothing but "stop": there is no request in it. */
export function isOnlyHush(said: string): boolean {
  const w = words(said);
  return (isHush(said) || isHushAlone(said)) && w.every((x) => HUSH_FILLER.has(x) || HUSH_ALONE.has(x) || HUSH.some((h) => h.includes(x)));
}

/** Words nobody ends a sentence with, and thinking sounds. "to", "się" and "tak" are left out: Polish sentences do end with them. */
const DANGLING = new Set([
  'że', 'i', 'a', 'ale', 'bo', 'żeby', 'aby', 'oraz', 'lub', 'albo', 'czy', 'jak', 'jeśli', 'jeżeli', 'gdy', 'kiedy', 'więc', 'czyli', 'ponieważ',
  'który', 'która', 'które', 'których', 'którą', 'którym', 'taka', 'taki', 'takie', 'z', 'ze', 'w', 'we', 'na', 'do', 'o', 'od', 'dla', 'po', 'przez', 'przy', 'pod', 'nad', 'za',
  'and', 'or', 'but', 'that', 'the', 'an', 'of', 'for', 'with', 'because', 'if', 'when', 'my', 'is',
]);
const THINKING = /^(y{2,}|e{2,}|e?h?m{2,}|uh+|um+|erm*)$/;

/** The user stopped in the middle of a sentence: "the second thing is that", "and, yyy…". They are thinking, not done. */
export function isUnfinished(said: string): boolean {
  const last = words(said).at(-1);
  if (!last) return false;
  if (THINKING.test(last) || /(,|…|\.\.\.)\s*$/.test(said)) return true;
  return !/[.!?]\s*$/.test(said) && DANGLING.has(last);
}
