// Urgent-card heuristic. Bots on the cached 1.0 tool schema cannot send `urgent`, so a card is also
// urgent when its title (after any "<sender>:" prefix was stripped) starts with "!" (the "!" is
// removed) or reads like an approval request.
export const URGENT_WORDS_RE = /\b(?:approve|approval|needs (?:your )?ok|needs review|decision needed)\b/i;

export function urgencyFromTitle(title: string): { urgent: boolean; title: string } {
  const bang = /^\s*!+\s*/.exec(title);
  if (bang) {
    const rest = title.slice(bang[0].length);
    if (rest) return { urgent: true, title: rest }; // a bare "!" stays as it is
  }
  return { urgent: URGENT_WORDS_RE.test(title), title };
}
