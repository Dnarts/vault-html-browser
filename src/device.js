// One writer per installation. Obsidian's vault-local storage is not a synced file.
class DeviceState {
  constructor(plugin, field, defaults = {}) {
    this.app = plugin.app;
    this.io = this.app.vault.adapter;
    this.dir = plugin.manifest.dir || this.app.vault.configDir + '/plugins/' + plugin.manifest.id;
    this.key = plugin.manifest.id + '.device-state.v1';
    this.field = field;
    this.defaults = defaults;
    this.files = Object.create(null);
    this.settings = { ...defaults };
    this.best = new Map();
    this.own = new Map();
    this.queue = Promise.resolve();
    const cache = this.app.loadLocalStorage(this.key);
    this.device = /^[a-f0-9]{32}$/.test(cache?.id) ? cache.id :
      Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
    this.output = this.dir + '/state-' + this.device + '.json';
    if (cache?.id === this.device && Array.isArray(cache.rows))
      for (const row of cache.rows) this.merge(row, true);
    this.cache();
  }

  cache() {
    // Keep unsent local edits across mobile suspension. Never overwrite a shared
    // fallback file if this device cannot persist its identity.
    try {
      this.app.saveLocalStorage(this.key, { id: this.device, rows: [...this.own.values()] });
    } catch (error) { this.warn(error); }
  }

  warn(error) {
    console.warn(this.field, error);
    if (!this.warned) {
      this.warned = true;
      new Notice('Could not sync reading state. Existing files have been kept.');
    }
  }

  valid(row) {
    if (!Array.isArray(row) || row.length !== 3) return false;
    const [key, at, value] = row;
    if (typeof key !== 'string' || !Number.isSafeInteger(at) || at < 0) return false;
    if (key === 'last') return typeof value === 'string';
    if (key.startsWith('s:')) {
      const name = key.slice(2);
      return Object.hasOwn(this.defaults, name) && typeof value === typeof this.defaults[name];
    }
    if (!key.startsWith('f:') || !key.slice(2) || !value || typeof value !== 'object' || Array.isArray(value)) return false;
    return this.field === 'scrollPositions' ? Number.isFinite(value.y) :
      ['source', 'preview'].includes(value.mode);
  }

  merge(row, local) {
    if (!this.valid(row)) return;
    const [key, at, value] = row;
    // A deterministic tie-break also works for old conflict files with equal clocks.
    const wins = old => !old || at > old[1] ||
      (at === old[1] && JSON.stringify(value) > JSON.stringify(old[2]));
    if (local && wins(this.own.get(key))) this.own.set(key, row);
    if (!wins(this.best.get(key))) return;
    this.best.set(key, row);
    if (key === 'last') this.last = value;
    else if (key.startsWith('s:')) this.settings[key.slice(2)] = value;
    else {
      const pos = { ...value, at };
      if (this.field === 'scrollPositions') {
        pos.y = Math.max(0, Math.round(value.y));
        pos.ratio = Number.isFinite(value.ratio) ? Math.min(1, Math.max(0, value.ratio)) : 0;
        pos.vw = Number.isFinite(value.vw) ? Math.round(value.vw) : 0;
      }
      this.files[key.slice(2)] = pos;
    }
  }

  edit(key, value) {
    const at = Math.max(Date.now(), (this.best.get(key)?.[1] || 0) + 1);
    this.merge([key, at, value], true);
    this.cache();
    return at;
  }

  legacy(data, modified) {
    for (const [path, pos] of Object.entries(data[this.field] || {})) {
      this.merge(['f:' + path, pos?.at ?? 0, pos], true);
    }
    if (this.field !== 'savedFiles') return;
    // Pre-migration settings and last-tab paths had no individual timestamps.
    for (const k of Object.keys(this.defaults)) {
      if (Object.hasOwn(data, k)) this.merge(['s:' + k, modified, data[k]], true);
    }
    if (data.lastFilePath) this.merge(['last', modified, data.lastFilePath], true);
  }

  sync(write = false) {
    this.queue = this.queue.then(async () => {
      const { files } = await this.io.list(this.dir);
      let previous = null, writable = true;
      for (const path of files) {
        const name = path.split('/').pop();
        const match = /^(data|state-([a-f0-9]{32}))(?:[.]sync-conflict-[\w-]+)?[.]json$/.exec(name);
        if (!match) continue;
        try {
          const raw = await this.io.read(path);
          const data = JSON.parse(raw);
          if (match[1] === 'data') {
            const stat = await this.io.stat(path);
            this.legacy(data, Math.floor(stat?.mtime || 0));
          } else {
            if (data.version !== 1 || data.id !== match[2] || !Array.isArray(data.rows) ||
                !data.rows.every(row => this.valid(row))) throw Error('Invalid device state');
            for (const row of data.rows) this.merge(row, data.id === this.device);
            if (path === this.output) previous = raw;
          }
        } catch (error) {
          if (path === this.output) writable = false;
          this.warn(error);
        }
      }
      if (!write || !writable || !this.own.size) return;
      const rows = [...this.own.values()].sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0);
      const next = JSON.stringify({ version: 1, id: this.device, rows });
      this.cache();
      if (next === previous) return;
      if (previous === null && await this.io.exists(this.output)) return;
      await this.io.write(this.output, next);
    }).catch(error => this.warn(error));
    return this.queue;
  }
}
