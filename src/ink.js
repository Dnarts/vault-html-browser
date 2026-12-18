// Immutable mark IDs. Each installation writes only its own additions and
// explicit deletions. Absence from a partial Syncthing snapshot is not deletion.
function inkState(key, stem, device, validate) {
  if (!/^[a-f0-9]{32}$/.test(device)) throw Error('Invalid device');
  const own = stem+'-'+device+'.json';
  const legacy = stem+'.json';
  const accepts = name => name===legacy ||
    (name.startsWith(stem) && /^-[a-f0-9]{32}\.json$/.test(name.slice(stem.length)));
  const rows = new Map(), removed = new Set();
  let local = [], deleted = new Set();
  function ingest(name, text) {
    if (!accepts(name) || text.length>4194304) throw Error('Invalid file');
    const data = JSON.parse(text);
    if (data.path!==key || data.version!==(name===legacy?1:2)) throw Error('Unexpected format');
    const items = validate(data.marks);
    if (name!==legacy) {
      if (!Array.isArray(data.removed)) throw Error('Invalid deletions');
      for (const id of data.removed) {
        if (typeof id!=='string'||!/^[-a-f0-9]{36}$/i.test(id)) throw Error('Invalid ID');
        removed.add(id);
      }
      if (name===own) { local=items; deleted=new Set(data.removed); }
    }
    for (const m of items) {
      if (rows.has(m.id) && JSON.stringify(rows.get(m.id))!==JSON.stringify(m))
        throw Error('Conflicting mark ID');
      rows.set(m.id,m);
    }
  }
  function visible() { return validate([...rows.values()].filter(m=>!removed.has(m.id))); }
  function edit(seen, payload) {
    const next=validate(payload), keep=new Set(next.map(m=>m.id));
    for (const id of seen) if (!keep.has(id)) { deleted.add(id); removed.add(id); }
    for (const m of next) if (!seen.has(m.id)) {
      if (rows.has(m.id)||removed.has(m.id)) throw Error('Duplicate ID');
      rows.set(m.id,m);
      local.push(m);
    }
    visible();
    return JSON.stringify({version:2,path:key,marks:local.filter(m=>!removed.has(m.id)),removed:[...deleted]});
  }
  return {own,accepts,ingest,visible,edit};
}
