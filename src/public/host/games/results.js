// Final and round results appear one row at a time, last place first, each with a rising tone.
// rows: the <li> elements, best first. Returns a function that stops the show (rows stay visible).
export function revealRows(rows, { sound, stepMs = 320, onDone }) {
  const timers = [];
  const count = rows.length;
  rows.forEach((row, i) => {
    row.classList.add('waiting');
    const turn = count - 1 - i;
    timers.push(
      setTimeout(() => {
        row.classList.replace('waiting', 'revealed');
        sound.play('place', { strength: count > 1 ? turn / (count - 1) : 1 });
      }, (turn + 1) * stepMs),
    );
  });
  timers.push(setTimeout(() => onDone?.(), (count + 1) * stepMs));
  return () => {
    timers.forEach(clearTimeout);
    for (const row of rows) row.classList.remove('waiting');
  };
}

// Counts numbers up together: items are { from, to, show(value) }.
export function countUp(items, { sound, stepMs = 140 }) {
  const steps = Math.max(0, ...items.map((item) => item.to - item.from));
  for (const item of items) item.show(item.from);
  const timers = Array.from({ length: steps }, (_, i) =>
    setTimeout(() => {
      for (const item of items) if (item.from + i + 1 <= item.to) item.show(item.from + i + 1);
      sound.play('score', { strength: (i + 1) / steps });
    }, (i + 1) * stepMs),
  );
  return () => timers.forEach(clearTimeout);
}
