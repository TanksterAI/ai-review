// TEST ONLY. Runs an MCP App view's own script against a minimal stand-in DOM and host, so tests can
// check what the view renders and what it sends, with no browser and no dependency. Only what the
// views use is modelled: elements, text nodes, ids, classes, attributes, hidden, click listeners,
// postMessage to the host, and timers the test advances by hand.

class FakeText {
  nodeType = 3;
  text;
  constructor(text) {
    this.text = text;
  }
  get textContent() {
    return this.text;
  }
}

export class FakeElement {
  nodeType = 1;
  children = [];
  className = '';
  hidden = false;
  title = '';
  id = '';
  attributes = new Map();
  listeners = new Map();
  style = { colorScheme: '', props: new Map(), setProperty(k, v) { this.props.set(k, v); } };
  tagName;
  constructor(tagName) {
    this.tagName = tagName;
  }
  get textContent() {
    return this.children.map((c) => c.textContent).join('');
  }
  set textContent(value) {
    this.children = value === '' ? [] : [new FakeText(String(value))];
  }
  parent = null;
  append(...nodes) {
    for (const n of nodes) {
      const node = typeof n === 'string' ? new FakeText(n) : n;
      if (node instanceof FakeElement) node.parent = this;
      this.children.push(node);
    }
  }
  replaceChildren(...nodes) {
    this.children = [];
    this.append(...nodes);
  }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }
  getAttribute(name) {
    return this.attributes.get(name) ?? null;
  }
  addEventListener(type, fn) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  click() {
    for (const fn of this.listeners.get('click') ?? []) fn({ type: 'click', target: this });
  }
  getBoundingClientRect() {
    return { height: 100 + this.children.length };
  }
  /** Every element under this one, depth first. */
  all() {
    const out = [];
    const walk = (e) => {
      for (const c of e.children) if (c instanceof FakeElement) { out.push(c); walk(c); }
    };
    walk(this);
    return out;
  }
  /** Elements under this one that pass the test. */
  find(test) {
    return this.all().filter(test);
  }
}

/** Whether an element and every element above it that the view built is shown. */
export function shown(e) {
  for (let x = e; x; x = x.parent) if (x.hidden) return false;
  return true;
}

/** Loads the view's own script (the one <script> in its HTML) against the stand-in DOM and host. */
export function loadView(html) {
  const match = /<script>([\s\S]*)<\/script>/.exec(html);
  if (!match) throw new Error('the view has no inline script');
  const ids = new Map();
  for (const m of html.matchAll(/<(\w+)[^>]*\bid="([^"]+)"[^>]*>/g)) {
    const e = new FakeElement(m[1] );
    e.id = m[2] ;
    if (/\shidden[\s>]/.test(m[0]) || /\shidden$/.test(m[0].slice(0, -1))) e.hidden = true;
    for (const a of m[0].matchAll(/\b([a-z-]+)="([^"]*)"/g)) if (a[1] !== 'id' && a[1] !== 'class') e.setAttribute(a[1] , a[2] );
    const text = /^[^<]*/.exec(html.slice((m.index ?? 0) + m[0].length))[0];
    if (text.trim()) e.textContent = text;
    ids.set(e.id, e);
  }
  const sent = [];
  const parent = { postMessage(m) { sent.push(JSON.parse(JSON.stringify(m))); } };
  const listeners = [];
  const win = { parent, addEventListener(type, fn) { if (type === 'message') listeners.push(fn); } };
  const root = new FakeElement('html');
  const doc = {
    documentElement: root,
    body: new FakeElement('body'),
    getElementById(id) {
      const e = ids.get(id);
      if (!e) throw new Error(`the view asked for #${id}, which its markup does not have`);
      return e;
    },
    createElement: (tag) => new FakeElement(tag),
    createTextNode: (text) => new FakeText(String(text)),
  };
  let now = 0;
  const timers = [];
  const setTimeoutFake = (fn, ms) => { timers.push({ at: now + (ms ?? 0), fn }); return timers.length; };
  new Function('window', 'document', 'setTimeout', 'ResizeObserver', match[1] )(win, doc, setTimeoutFake, undefined);
  const deliverAs = (source, data) => { for (const fn of listeners) fn({ source, data }); };
  const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
  const last = (method) => [...sent].reverse().find((m) => m.method === method && m.id !== undefined);
  const view = {
    sent,
    deliver: (m) => deliverAs(parent, m),
    deliverFromElsewhere: (m) => deliverAs({}, m),
    byId: (id) => doc.getElementById(id),
    advance(ms) {
      now += ms;
      for (const t of timers.splice(0).sort((a, b) => a.at - b.at)) {
        if (t.at <= now) t.fn();
        else timers.push(t);
      }
    },
    settle,
    last,
    answer(method, result, error) {
      const req = last(method);
      if (!req) throw new Error(`the view sent no ${method}`);
      deliverAs(parent, error ? { jsonrpc: '2.0', id: req.id, error } : { jsonrpc: '2.0', id: req.id, result });
      return req;
    },
    async connect(hostContext = { displayMode: 'inline', availableDisplayModes: ['inline', 'fullscreen'] }) {
      view.answer('ui/initialize', { protocolVersion: '2026-01-26', hostCapabilities: { serverTools: {}, openLinks: {} }, hostContext });
      await settle();
    },
  };
  return view;
}

/** The text of an element, with runs of whitespace closed up. */
export const textOf = (e)=> e.textContent.replace(/\s+/g, ' ').trim();

/** Buttons under `root` whose text matches. */
export const buttons = (root, label)=> root.find((e) => e.tagName === 'button' && label.test(e.textContent));
