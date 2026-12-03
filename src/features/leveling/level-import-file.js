const {MAX_LEVEL}=require("./levelling");
const idPattern = /^\d{15,20}$/;
const idKeys = ["user_id", "userid", "id", "user"];
const xpKeys = ["total_xp", "totalxp", "xp", "exp"];
const levelKeys = ["level", "lvl"];
const integer = (value, max) => {
  if (typeof value === "string" && /^\d+$/.test(value.trim())) value = Number(value);
  return Number.isSafeInteger(value) && value >= 0 && value <= max ? value : null;
};

function csvFields(line, delimiter) {
  const fields = [];
  let offset = 0;
  while (offset <= line.length) {
    if (line[offset] === '"') {
      const match = /^"((?:[^"]|"")*)" *(?:([,;\t])|$)/.exec(line.slice(offset));
      if (!match || (match[2] && match[2] !== delimiter)) throw new Error("invalid quoted CSV field");
      fields.push(match[1].replaceAll('""','"'));
      offset += match[0].length;
      if (!match[2]) break;
    } else {
      const end = line.indexOf(delimiter,offset);
      fields.push((end < 0 ? line.slice(offset) : line.slice(offset,end)).trim());
      if (end < 0) break;
      offset=end+1;
    }
  }
  return fields;
}

function parseLevelFile(text, filename, cumulative) {
  const rows = [], clean = text.replace(/^\uFEFF/,"").trim();
  const validKey = (keys, aliases) => keys.findIndex(key => aliases.includes(key));
  const get = (row, aliases) => {
    const key = Object.keys(row).find(k => aliases.includes(k.toLowerCase()));
    return key === undefined ? undefined : row[key];
  };
  let invalid = 0;
  function push(id, xp, level, roleLevel) {
    const hasXP = xp !== "" && xp != null, hasLevel = level !== "" && level != null;
    const estimated = !hasXP && !hasLevel && roleLevel !== "" && roleLevel != null;
    const total = hasXP ? integer(xp, Number.MAX_SAFE_INTEGER) : 0;
    const tier = hasLevel || estimated ? integer(estimated ? roleLevel : level, MAX_LEVEL) : 0;
    // Snowflakes in JSON must be strings, to avoid rounding to another member.
    if (typeof id !== "string" || !idPattern.test(id.trim()) || (!hasXP && !hasLevel && !estimated) ||
        total === null || tier === null) { invalid++; return; }
    rows.push({name:id.trim(),total:Math.max(total,cumulative(tier)),...(estimated ? {roleLevel:tier} : {})});
  }
  if (/\.json$/i.test(filename)) {
    const data = JSON.parse(clean);
    if (!data || typeof data !== "object") throw new Error("expected an object or array");
    const records = Array.isArray(data) ? data : data.players ?? data.users;
    if (records !== undefined) {
      if (!Array.isArray(records)) throw new Error("expected a player array");
      for (const row of records) {
        if (!row || typeof row !== "object") { invalid++; continue; }
        push(get(row,idKeys),get(row,xpKeys),get(row,levelKeys));
      }
    } else {
      for (const [id,value] of Object.entries(data)) {
        if (value && typeof value === "object") push(id,get(value,xpKeys),get(value,levelKeys));
        else push(id,value);
      }
    }
  } else if (clean) {
    const lines = clean.split(/\r?\n/).filter(line => line.trim());
    const delimiter = [",",";","\t"].find(c => lines[0].includes(c)) || ",";
    const headers = csvFields(lines[0],delimiter).map(value=>value.trim().toLowerCase());
    const hasHeader = !idPattern.test(headers[0]);
    const columns = hasHeader ? [validKey(headers,idKeys),validKey(headers,xpKeys),validKey(headers,levelKeys),headers.indexOf("role_level")] : [0,1,2];
    if (columns[0]<0 || columns.slice(1).every(index=>index<0)) throw new Error("expected user_id and xp or level");
    for (const line of lines.slice(hasHeader ? 1 : 0)) {
      const fields=csvFields(line,delimiter);
      push(...columns.map(index=>fields[index]));
    }
  }
  // Keep the largest effective total if an export contains multiple rows for a member.
  const highest = new Map();
  for (const row of rows) {
    const prior = highest.get(row.name);
    if (!prior || (row.roleLevel === undefined && prior.roleLevel !== undefined) ||
        ((row.roleLevel === undefined) === (prior.roleLevel === undefined) && row.total > prior.total)) highest.set(row.name,row);
  }
  return {rows:[...highest.values()],invalid:Array(invalid).fill("invalid file row")};
}

module.exports = {parseLevelFile};
