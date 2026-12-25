export function restartToastTimer(
  current: ReturnType<typeof setTimeout> | null,
  onDismiss: () => void,
  delayMs = 4500,
): ReturnType<typeof setTimeout> {
  if (current !== null) clearTimeout(current);
  return setTimeout(onDismiss, delayMs);
}
