// The time the GD lifecycle sweep checks against. Tests move it forward instead of waiting out
// a real discussion.
export const clock = {
  now: (): number => Date.now(),
};
