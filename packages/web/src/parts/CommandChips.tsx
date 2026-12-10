import "./Composer.css";

/** Spec §3: sent as ordinary turn text, which the socratic-tutor skill understands. */
export const COMMANDS = ["Show progress", "Harder", "Easier", "Just tell me"] as const;
export type Command = (typeof COMMANDS)[number];

export interface CommandChipsProps {
  onCommand(text: Command): void;
  disabled?: boolean;
  commands?: readonly Command[];
}

export function CommandChips({ onCommand, disabled, commands = COMMANDS }: CommandChipsProps) {
  return (
    <div class="chips" role="group" aria-label="Quick commands">
      {commands.map((c) => (
        <button key={c} type="button" class="chip" disabled={disabled} onClick={() => onCommand(c)}>
          {c}
        </button>
      ))}
    </div>
  );
}
