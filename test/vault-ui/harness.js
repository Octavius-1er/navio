// Browser side of the test bench. `node --test` also loads this file in Node, where it does nothing.
if (typeof document !== 'undefined') {
  const [{ mountVault }, { FakeVault }] = await Promise.all([import('/js/vault/ui.js'), import('/__test/fake-vault.js')]);
  const bus = new EventTarget();
  const log = [];
  bus.emit = (name, detail = {}) => {
    log.push({ name, detail });
    bus.dispatchEvent(new CustomEvent(name, { detail }));
  };
  bus.on = (name, fn) => {
    const f = (e) => fn(e.detail);
    bus.addEventListener(name, f);
    return () => bus.removeEventListener(name, f);
  };
  let vault = new FakeVault();
  if (new URLSearchParams(location.search).has('real')) {
    const { Vault, TEST_OPTIONS } = await import('/js/vault/store.js');
    vault = new Vault({ [TEST_OPTIONS]: { iterations: 1000, dbName: 'navio-ui-test' } });
  }
  const ui = mountVault({ vault, bus, panel: document.querySelector('#panel'), prompt: document.querySelector('#prompt') });
  document.querySelector('#opener').addEventListener('click', () => bus.emit('panel:open', { name: 'vault' }));
  window.t = { vault, bus, log, ui };
}
