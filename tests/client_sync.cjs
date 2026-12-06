// Run the production client sync logic against the real server in isolated JS contexts.
// The DOM stub only implements the interface needed by the sync tests.
const assert = require('node:assert/strict');
const {readFileSync, mkdtempSync, rmSync} = require('node:fs');
const {tmpdir} = require('node:os');
const {join} = require('node:path');
const {spawn} = require('node:child_process');
const {createContext, runInContext} = require('node:vm');
const {randomBytes} = require('node:crypto');
const {once} = require('node:events');

const source = readFileSync(join(__dirname, '../public/app.js'), 'utf8');
const storage = () => ({
  setItem(key, value) { this[key] = String(value); },
  getItem(key) { return this[key] ?? null; },
  removeItem(key) { delete this[key]; },
});

function device(url, previous = {}) {
  const local = previous.local ?? storage();
  const session = previous.session ?? storage();
  const elements = new Map();
  const element = () => ({
    dataset: {}, clientWidth: 0, options: [], classList: {toggle() {}},
    replaceChildren(...children) { this.options = children; },
    append() {}, addEventListener() {}, setAttribute() {},
  });
  let offline = false;
  let afterWrite;
  let dropReply = false;
  let rejectStorage = false;
  const vm = createContext({
    location: new URL(url), navigator: {}, crypto, URLSearchParams, TextEncoder, AbortSignal, Intl,
    localStorage: new Proxy(local, {get(target, property) {
      if (property === 'setItem' && rejectStorage) return () => { throw new Error('Quota exceeded'); };
      return target[property];
    }}),
    sessionStorage: session,
    fetch: async (path, init) => {
      if (offline) throw new TypeError('Disconnected');
      const response = await fetch(new URL(path, url), init);
      if (init.method === 'POST' && afterWrite) {
        const callback = afterWrite;
        afterWrite = undefined;
        await callback();
      }
      if (init.method === 'POST' && dropReply) {
        dropReply = false;
        throw new TypeError('Response dropped');
      }
      return response;
    },
    document: {
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, element());
        return elements.get(id);
      },
      querySelectorAll: () => [], addEventListener() {}, createElement: element,
    },
    window: {addEventListener() {}}, ResizeObserver: class {observe() {}},
    Option: function (text, value) { this.text = text; this.value = value; },
    setInterval() {}, setTimeout() {}, clearTimeout() {}, requestAnimationFrame() {}, cancelAnimationFrame() {},
  });
  runInContext(source.replace(/\nstart\(\);\s*$/, ''), vm);
  return {
    local, session,
    disconnect(value) { offline = value; },
    dropReply() { dropReply = true; },
    rejectStorage() { rejectStorage = true; },
    afterWrite(callback) { afterWrite = callback; },
    run: expression => runInContext(expression, vm),
  };
}

async function verify(origin) {
  const key = randomBytes(32).toString('hex');
  const view = randomBytes(32).toString('hex');
  const response = await fetch(origin + '/api/boards', {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({edit: key, view}),
  });
  assert.equal(response.status, 201);
  const {id} = await response.json();
  const url = origin + '/#board=' + id + '&key=' + key;
  let laptop = device(url);
  const phone = device(url);
  await laptop.run('start()');
  laptop.run("patch('title', 'Draft'); patch('stage', 'Compose'); patch('inspector', false); patch('position', 310)");
  await laptop.run('sync()');
  await phone.run('start()');
  assert.equal(phone.run('values().title'), 'Draft');
  assert.equal(phone.run('values().stage'), 'Compose');
  assert.equal(phone.run('values().inspector'), false);
  assert.equal(phone.run('values().position'), 310);

  laptop.disconnect(true);
  laptop.run("patch('title', 'Offline change')");
  await laptop.run('sync()');
  laptop = device(url, laptop);
  laptop.disconnect(true);
  await laptop.run('start()');
  assert.equal(laptop.run('values().title'), 'Offline change');
  phone.run("patch('metric', 'precision')");
  await phone.run('sync()');
  laptop.disconnect(false);
  laptop.dropReply();
  await laptop.run('sync()');
  assert.ok(laptop.run('journal.flight'));
  await laptop.run('sync()');
  assert.equal(laptop.run('Object.keys(journal.pending).length'), 0);
  assert.equal(laptop.run('values().metric'), 'precision');

  await phone.run('sync()');
  phone.run("patch('title', 'Phone edit')");
  await phone.run('sync()');
  laptop.run("patch('title', 'Laptop edit')");
  await laptop.run('sync()');
  assert.ok(laptop.run('journal.pending.title.conflict'));
  laptop = device(url, laptop);
  await laptop.run('start()');
  assert.ok(laptop.run('journal.pending.title.conflict'));
  laptop.run("resolveConflict('title', false)");
  assert.equal(laptop.run('values().title'), 'Phone edit');
  assert.equal(laptop.run('journal.pending.title'), undefined);

  laptop.run("patch('title', 'First keystroke')");
  laptop.afterWrite(() => laptop.run("patch('title', 'Second keystroke')"));
  await laptop.run('sync()');
  await phone.run('sync()');
  assert.equal(phone.run('values().title'), 'Second keystroke');
  assert.equal(laptop.run('Object.keys(journal.pending).length'), 0);

  laptop.rejectStorage();
  laptop.disconnect(true);
  laptop.run("patch('notes', 'Pending in memory')");
  assert.equal(laptop.run("$('status').textContent"), 'Local storage unavailable');
  assert.equal(laptop.run('values().notes'), 'Pending in memory');
  console.log('PASS: isolated client sessions, restored UI state, offline journal recovery, lost response, conflict choice, in-flight edits, and quota errors');
}

async function main() {
  const path = mkdtempSync(join(tmpdir(), 'resumeboard-'));
  const child = spawn(process.env.PYTHON || 'python', ['-u', '-c', [
    'import sys',
    'from server import make_server',
    'with make_server("127.0.0.1", 0, sys.argv[1]) as server:',
    '    print(server.server_port, flush=True)',
    '    server.serve_forever()',
  ].join('\n'), join(path, 'test.sqlite3')], {cwd: join(__dirname, '..'), stdio: ['ignore', 'pipe', 'inherit']});
  try {
    const [port] = await Promise.race([
      once(child.stdout, 'data'),
      once(child, 'exit').then(([code]) => { throw new Error('Test server exited: ' + code); }),
    ]);
    await verify('http://127.0.0.1:' + String(port).trim());
  } finally {
    if (child.exitCode === null) {
      child.kill();
      await once(child, 'exit');
    }
    rmSync(path, {recursive: true, force: true});
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
