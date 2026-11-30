function desiredChanges(
  rewards,
  level,
  held,
  { replace = false, remove = false, above = 0 } = {},
) {
  const entries = Object.entries(rewards)
    .map(([n, id]) => [Number(n), id])
    .sort((a, b) => b[0] - a[0]);
  const best = entries.find(([n]) => n <= level)?.[1];
  return entries
    .flatMap(([n, id]) => {
      if (
        n <= level &&
        (replace || n > above) &&
        (!replace || best === id) &&
        !held.has(id)
      )
        return [{ add: true, id }];
      if (((remove && n > level) || (replace && best !== id)) && held.has(id))
        return [{ add: false, id }];
      return [];
    })
    .sort((a, b) => Number(b.add) - Number(a.add));
}
function nextRetry(attempt, now) {
  return now + Math.min(6 * 3600000, 60000 * 2 ** Math.min(attempt, 9));
}
module.exports = { desiredChanges, nextRetry };
