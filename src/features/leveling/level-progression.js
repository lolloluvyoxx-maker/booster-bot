const legacy = require("./levelling");
const curves = new Set(["legacy", "linear", "exponential", "constant"]);
const compiled = new Map();
function parseCurve(name, scale = "1") {
  if (name === "flat") name = "constant";
  const percent = Math.round(Number(scale) * 100);
  if (!curves.has(name) || !/^\d+(\.\d{1,2})?$/.test(scale) ||
      percent < 1 || percent > 1000 || (name === "legacy" && percent !== 100)) return null;
  return {name, percent};
}

// Arcane's options describe the cost of the level being reached.
function progression(guild) {
  const {name, percent} = guild.xpCurve || {};
  if (!curves.has(name) || name === "legacy" || !Number.isInteger(percent) || percent < 1 || percent > 1000)
    return legacy;
  const key = name + ":" + percent;
  if (compiled.has(key)) return compiled.get(key);
  const cost = target => name === "constant" ? 1000 : name === "linear" ? 100 * target + 75
    : 5 * target * target + 50 * target + 75;
  // The rounding remainder repeats every 20 levels for all three curves.
  const corrections = [0n];
  for (let i = 1; i <= 20; i++) {
    const remainder = cost(i) * percent % 100;
    corrections.push(corrections[i - 1] + BigInt(remainder >= 50 ? 100 - remainder : -remainder));
  }
  function exact(level) {
    const l = BigInt(level);
    const sum = name === "constant" ? 1000n*l : name === "linear" ? 50n*l*(l+1n)+75n*l
      : 5n*l*(l+1n)*(2n*l+1n)/6n+25n*l*(l+1n)+75n*l;
    return (sum*BigInt(percent) + corrections[20]*(l/20n) + corrections[level%20])/100n;
  }
  const cumulative = level => Number(exact(level));
  const need = level => Number(exact(level+1) - exact(level));
  function levelOf(total) {
    total = legacy.xpTotal(total);
    if (total === null) return {level:0, into:0};
    const xp = BigInt(total);
    let low = 0, high = 1;
    while (exact(high) <= xp) high *= 2;
    while (high - low > 1) {
      const mid = low + Math.floor((high-low)/2);
      if (exact(mid) <= xp) low = mid;
      else high = mid;
    }
    return {level:low, into:total - cumulative(low)};
  }
  const result = { cumulative, need, levelOf };
  compiled.set(key,result);
  return result;
}

module.exports = { parseCurve, progression };
