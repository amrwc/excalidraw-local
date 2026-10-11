import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import vm from "node:vm";

test("conditional scene and library saves preserve newer file contents", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "excalidraw-concurrency-"));
  const file = path.join(dir, "board.json");
  const scene = (ids) => ({ elements: ids.map((id) => ({ id })), appState: {}, files: {} });
  fs.writeFileSync(file, JSON.stringify({ ...scene(["original"]), libraryItems: ["library"] }));
  const server = spawn(process.execPath, ["server.js", file], { cwd: import.meta.dirname });
  t.after(async () => {
    if (server.exitCode === null && server.signalCode === null) {
      server.kill();
      await once(server, "exit");
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const url = await new Promise((resolve, reject) => {
    let output = "";
    server.stdout.on("data", (chunk) => {
      output += chunk;
      const match = output.match(/http:\/\/localhost:\d+/);
      if (match) {
        resolve(match[0]);
      }
    });
    server.stderr.on("data", (chunk) => { output += chunk; });
    server.on("error", reject);
    server.on("exit", () => reject(new Error(output)));
  });
  async function load() {
    const res = await fetch(url + "/load");
    assert.equal(res.status, 200);
    return { version: res.headers.get("etag"), data: await res.json() };
  }
  function save(route, data, version) {
    return fetch(url + route, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(version ? { "If-Match": version } : {}) },
      body: JSON.stringify(data),
    });
  }
  function bytes() {
    return fs.readFileSync(file, "utf8");
  }

  await t.test("two clients cannot overwrite each other", async () => {
    const first = await load();
    const second = await load();
    assert.equal((await save("/save", scene(["original", "new"]), first.version)).status, 200);
    const newer = bytes();
    const stale = await save("/save", scene(["original"]), second.version);
    assert.equal(stale.status, 409, "stale client must be rejected");
    assert.equal(bytes(), newer);
  });

  await t.test("external edits invalidate scene and library saves", async () => {
    const client = await load();
    fs.writeFileSync(file, JSON.stringify({ ...scene(["external"]), libraryItems: ["external-library"] }));
    const newer = bytes();
    assert.equal((await save("/save", scene(["stale"]), client.version)).status, 409);
    assert.equal((await save("/save-library", { libraryItems: [] }, client.version)).status, 409);
    assert.equal(bytes(), newer);
  });

  await t.test("ordinary edits, deletions and library updates share a version", async () => {
    const client = await load();
    let saved = await save("/save", scene(["a", "b"]), client.version);
    assert.equal(saved.status, 200);
    assert.deepEqual(JSON.parse(bytes()).libraryItems, ["external-library"]);
    saved = await save("/save", scene([]), saved.headers.get("etag"));
    assert.equal(saved.status, 200);
    assert.deepEqual(JSON.parse(bytes()).elements, []);
    saved = await save("/save-library", { libraryItems: ["new-library"] }, saved.headers.get("etag"));
    assert.equal(saved.status, 200);
    assert.deepEqual(JSON.parse(bytes()).elements, []);
    assert.deepEqual(JSON.parse(bytes()).libraryItems, ["new-library"]);
    saved = await save("/save-library", { libraryItems: [] }, saved.headers.get("etag"));
    assert.equal(saved.status, 200);
    assert.deepEqual(JSON.parse(bytes()).libraryItems, []);
  });

  await t.test("overlapping writes accept only one matching version", async () => {
    const client = await load();
    const responses = await Promise.all([
      save("/save", scene(["winner"]), client.version),
      save("/save-library", { libraryItems: ["winner"] }, client.version),
    ]);
    assert.deepEqual(responses.map((r) => r.status).sort(), [200, 409]);
  });

  await t.test("pre-fix tabs cannot save without a version", async () => {
    const newer = bytes();
    for (const route of ["/save", "/save-library"]) {
      assert.equal((await save(route, scene(["legacy"]))).status, 428);
    }
    assert.equal(bytes(), newer);
  });

  for (const failure of [409, 428, 500, "network"]) {
    await t.test(`browser preserves unsaved work and pauses queued saves after ${failure}`, async () => {
      const html = await (await fetch(url)).text();
      const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1]
        .replace(/^\s*import .*;$/gm, "");
      const nodes = new Map();
      const events = {};
      const timers = new Map();
      const states = [];
      let stateIndex = 0;
      let effectRan = false;
      let component;
      let editor;
      let reloaded = false;
      let confirmed = false;
      const requests = [];
      const flush = () => new Promise((resolve) => setImmediate(resolve));
      function render() {
        stateIndex = 0;
        editor = component();
      }
      const React = {
        createElement: (type, props) => ({ type, props }),
        useState(initial) {
          const index = stateIndex++;
          if (!(index in states)) {
            states[index] = initial;
          }
          return [states[index], (value) => { states[index] = value; render(); }];
        },
        useEffect(effect) {
          if (!effectRan) {
            effectRan = true;
            effect();
          }
        },
      };
      vm.runInNewContext(script, {
        React,
        ReactDOM: { createRoot: () => ({ render: (element) => { component = element.type; render(); } }) },
        ExcalidrawLib: { Excalidraw: "editor", useHandleLibrary() {} },
        document: { getElementById(id) {
          if (!nodes.has(id)) {
            nodes.set(id, { hidden: true, textContent: "" });
          }
          return nodes.get(id);
        } },
        window: { addEventListener: (name, callback) => { events[name] = callback; } },
        location: { reload: () => { reloaded = true; } },
        confirm: () => confirmed,
        console,
        setTimeout(fn) { const id = {}; timers.set(id, fn); return id; },
        clearTimeout: (id) => timers.delete(id),
        fetch: async (route, options) => {
          if (route === "/load") {
            return new Response(JSON.stringify(scene(["loaded"])), { headers: { ETag: '"v1"' } });
          }
          return new Promise((resolve, reject) => requests.push({ route, options, resolve, reject }));
        },
      });
      await flush();
      let elements = [{ id: "unsaved" }];
      editor.props.excalidrawAPI({
        getSceneElements: () => elements, getAppState: () => ({}), getFiles: () => ({}),
      });
      function runTimers() {
        const callbacks = [...timers.values()];
        timers.clear();
        callbacks.forEach((fn) => fn());
      }
      editor.props.onChange();
      editor.props.onLibraryChange(["library"]);
      runTimers();
      await flush();
      assert.equal(requests.length, 1, "scene and library requests must not overlap");
      assert.equal(requests[0].options.headers["If-Match"], '"v1"');
      requests[0].resolve(new Response("OK", { headers: { ETag: '"v2"' } }));
      await flush();
      assert.equal(requests.length, 2);
      assert.equal(requests[1].options.headers["If-Match"], '"v2"');
      elements = [{ id: "edited-while-saving" }];
      editor.props.onChange();
      runTimers();
      if (failure === "network") {
        requests[1].reject(new Error("Connection lost"));
      } else {
        requests[1].resolve(new Response("Save rejected", { status: failure }));
      }
      await flush();
      assert.equal(nodes.get("save-notice").hidden, false);
      assert.match(nodes.get("save-message").textContent, failure === 409 || failure === 428 ? /conflict/i : /failed/i);
      assert.equal(requests.length, 2, "queued saves stop after conflict");
      editor.props.onChange();
      runTimers();
      await flush();
      assert.equal(requests.length, 2);
      assert.equal(nodes.get("save-notice").hidden, false);
      assert.deepEqual(elements, [{ id: "edited-while-saving" }]);
      assert.equal(editor.props.initialData.elements[0].id, "loaded");
      assert.equal(reloaded, false);
      let prevented = false;
      events.beforeunload({ preventDefault() { prevented = true; } });
      assert.equal(prevented, true);
      nodes.get("reload-board").onclick();
      assert.equal(reloaded, false, "cancelled reload preserves work");
      confirmed = true;
      nodes.get("reload-board").onclick();
      assert.equal(reloaded, true);
    });
  }

  await t.test("unreadable board never becomes an empty successful load", async () => {
    const client = await load();
    fs.writeFileSync(file, "invalid JSON");
    assert.equal((await fetch(url + "/load")).status, 500);
    assert.equal((await save("/save", scene([]), client.version)).status, 409);
    assert.equal(bytes(), "invalid JSON");
  });
});
