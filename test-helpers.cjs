const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const text = fs.readFileSync('src/plugin.js', 'utf8');
const source = text.slice(text.indexOf('async function ensureEmbeddedModules'), text.indexOf('module.exports=VaultBrowser'));
const helpers = {'engine.cjs':'one', 'annotations-v2.cjs':'עברית — данные 🐙'};
function fixture(t, modules = helpers) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'viewer-test-'));
  t.after(() => fs.rmSync(tmp, {recursive:true, force:true}));
  const folder = '.custom/plugins/vault-html-browser';
  const full = name => path.join(tmp, name);
  const dir = full(folder);
  fs.mkdirSync(dir, {recursive:true});
  const writes = [];
  const adapter = {
    getFullPath:full,
    readBinary: async name => Uint8Array.from(await fs.promises.readFile(full(name))).buffer,
    writeBinary: async (name, bytes) => {
      writes.push(name);
      await fs.promises.writeFile(full(name),new Uint8Array(bytes));
    },
    remove:name => fs.promises.unlink(full(name))
  };
  const install = Function('fs','path','crypto','embeddedModules',source+';return ensureEmbeddedModules')(
    fs,path,require('node:crypto'),modules);
  return {install: (name=folder)=>install({configDir:'.custom',adapter},name),adapter,writes,dir,
    target:path.join(dir,'engine.cjs'),tmp};
}
test('adapter installs exact UTF-8 bytes, skips unchanged modules, repairs only stale code',async t=>{
  const f=fixture(t);
  assert.equal(await f.install(),f.dir);
  assert.equal(f.writes.length,2);
  for(const [name,content] of Object.entries(helpers))
    assert.equal(fs.readFileSync(path.join(f.dir,name),'utf8'),content);
  await f.install();
  assert.equal(f.writes.length,2);
  fs.writeFileSync(f.target,'two');
  await f.install();
  assert.equal(f.writes.length,3);
  assert(f.writes.every(name=>name.endsWith('.tmp')));
  assert.equal(fs.readFileSync(f.target,'utf8'),'one');
});
test('failed or incomplete writes keep the working helper and clean staging',async t=>{
  const f=fixture(t);
  fs.writeFileSync(f.target,'original');
  const write=f.adapter.writeBinary;
  f.adapter.writeBinary=(name,buffer)=>write(name,buffer.slice(1));
  await assert.rejects(f.install(),/Incomplete/);
  f.adapter.writeBinary=async(name,buffer)=>{await write(name,buffer);throw Error('no space')};
  await assert.rejects(f.install(),/no space/);
  assert.deepEqual(fs.readdirSync(f.dir),['engine.cjs']);
  assert.equal(fs.readFileSync(f.target,'utf8'),'original');
});
test('refuse paths outside the plugin folder, symlinks and multiply linked helpers',async t=>{
  const f=fixture(t);
  await assert.rejects(f.install('.custom/plugins/..'),/Invalid plugin/);
  await assert.rejects(f.install('other/folder'),/Invalid plugin/);
  await assert.rejects(fixture(t,{'../ignored.cjs':'x'}).install(),/Invalid helper name/);
  const file=path.join(f.tmp,'note');
  fs.writeFileSync(file,'original');
  fs.symlinkSync(file,f.target);
  await assert.rejects(f.install(),/Invalid helper file/);
  fs.unlinkSync(f.target);
  fs.linkSync(file,f.target);
  await assert.rejects(f.install(),/Invalid helper file/);
  assert.equal(fs.readFileSync(file,'utf8'),'original');
  assert.equal(f.writes.length,0);
});
