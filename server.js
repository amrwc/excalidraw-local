import express from "express";
import fs from "fs";
import path from "path";
import net from "net";
import { createHash } from "node:crypto";

const FILE = path.resolve(process.argv[2] || "./board.json");

const dir = path.dirname(FILE);
if (!fs.existsSync(dir)) {
  console.error(`Directory does not exist: ${dir}`);
  process.exit(1);
}
if (!fs.existsSync(FILE)) {
  fs.writeFileSync(FILE, JSON.stringify({ type: "excalidraw", version: 2, source: "local", elements: [], appState: {}, files: {}, libraryItems: [] }, null, 2));
}

function findAvailablePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
    server.on("error", reject);
  });
}

const app = express();

app.use(express.json({ limit: "50mb" }));
app.use((req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

function revision(raw) {
  return '"' + createHash("sha256").update(raw).digest("hex") + '"';
}

// ---------- HTML ----------
app.get("/", (req, res) => {
  res.send(`
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Local Excalidraw</title>
  <link rel="stylesheet" href="https://esm.sh/@excalidraw/excalidraw@0.18.0/dist/dev/index.css" />
  <style>
    html, body { height: 100%; margin: 0; }
    body { display: flex; flex-direction: column; }
    #app { flex: 1; min-height: 0; }
    #save-notice { padding: 12px; background: #fff3cd; color: #332701; font: 14px sans-serif; }
  </style>
  <script>
    window.EXCALIDRAW_ASSET_PATH = "https://esm.sh/@excalidraw/excalidraw@0.18.0/dist/prod/";
  </script>
  <script type="importmap">
    {
      "imports": {
        "react": "https://esm.sh/react@19.0.0",
        "react/jsx-runtime": "https://esm.sh/react@19.0.0/jsx-runtime",
        "react-dom": "https://esm.sh/react-dom@19.0.0"
      }
    }
  </script>
</head>
<body>
  <div id="save-notice" role="alert" hidden>
    <span id="save-message"></span>
    <button id="reload-board" type="button">Reload newer content…</button>
  </div>
  <div id="app"></div>
  <script type="module">
    import * as ExcalidrawLib from "https://esm.sh/@excalidraw/excalidraw@0.18.0/dist/dev/index.js?external=react,react-dom";
    import React from "https://esm.sh/react@19.0.0";
    import ReactDOM from "https://esm.sh/react-dom@19.0.0/client";

    const { Excalidraw, useHandleLibrary } = ExcalidrawLib;

    let saveTimeout = null;
    let libSaveTimeout = null;
    let version = null;
    let saveQueue = Promise.resolve();
    let pendingSaves = 0;
    let blocked = false;
    let discarding = false;

    function stopSaving(message) {
      blocked = true;
      document.getElementById("save-message").textContent = message;
      document.getElementById("save-notice").hidden = false;
    }

    document.getElementById("reload-board").onclick = () => {
      if (confirm("Reload the saved board and discard unsaved work in this tab? Export any work you want to keep first.")) {
        discarding = true;
        location.reload();
      }
    };
    window.addEventListener("beforeunload", (event) => {
      if (!discarding && (blocked || pendingSaves || saveTimeout || libSaveTimeout)) {
        event.preventDefault();
        event.returnValue = "";
      }
    });

    function save(url, data) {
      if (blocked) {
        return;
      }
      const body = JSON.stringify(data);
      pendingSaves++;
      // Scene and library saves share one file revision, so send them in order.
      saveQueue = saveQueue.then(async () => {
        if (blocked) {
          return;
        }
        const res = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json", "If-Match": version },
          body,
        });
        if (res.status === 409 || res.status === 428) {
          stopSaving("Save conflict: the board changed elsewhere. Autosave is paused; your unsaved work remains in this tab. Export any work you want to keep before reloading.");
          return;
        }
        if (!res.ok || !res.headers.get("ETag")) {
          throw new Error("Save failed");
        }
        version = res.headers.get("ETag");
      }).catch(() => {
        stopSaving("Save failed. Autosave is paused; your work remains in this tab. Export any work you want to keep before reloading.");
      }).finally(() => { pendingSaves--; });
    }

    function debounce(fn) {
      clearTimeout(saveTimeout);
      saveTimeout = setTimeout(() => { saveTimeout = null; fn(); }, 500);
    }

    function debounceLib(fn) {
      clearTimeout(libSaveTimeout);
      libSaveTimeout = setTimeout(() => { libSaveTimeout = null; fn(); }, 500);
    }

    async function loadInitialData() {
      try {
        const res = await fetch("/load");
        if (!res.ok || !res.headers.get("ETag")) {
          throw new Error("Load failed");
        }
        const data = await res.json();
        version = res.headers.get("ETag");
        return data;
      } catch {
        stopSaving("Could not load the saved board. Saving is disabled. Reload to try again.");
        return null;
      }
    }

    function sanitizeAppState(appState) {
      if (!appState || typeof appState !== "object") return {};
      return {
        viewBackgroundColor: appState.viewBackgroundColor,
        gridSize: appState.gridSize,
        zoom: appState.zoom,
        scrollX: appState.scrollX,
        scrollY: appState.scrollY,
        theme: appState.theme
      };
    }

    function App() {
      const [initialData, setInitialData] = React.useState(null);
      const [excalidrawAPI, setExcalidrawAPI] = React.useState(null);

      React.useEffect(() => {
        loadInitialData().then(setInitialData);
      }, []);

      useHandleLibrary({ excalidrawAPI });

      if (!initialData) {
        return React.createElement("div", null, "Loading...");
      }

      return React.createElement(Excalidraw, {
        initialData: {
          elements: Array.isArray(initialData.elements) ? initialData.elements : [],
          files: initialData.files || {},
          appState: sanitizeAppState(initialData.appState),
          libraryItems: Array.isArray(initialData.libraryItems) ? initialData.libraryItems : []
        },

        excalidrawAPI: (api) => setExcalidrawAPI(api),

        onLibraryChange: (items) => {
          debounceLib(() => {
            save("/save-library", { libraryItems: items });
          });
        },

        onChange: () => {
          if (!excalidrawAPI) return;

          debounce(() => {
            try {
              const data = {
                type: "excalidraw",
                version: 2,
                source: "local",
                elements: excalidrawAPI.getSceneElements(),
                appState: sanitizeAppState(excalidrawAPI.getAppState()),
                files: excalidrawAPI.getFiles()
              };

              save("/save", data);
            } catch (e) {
              console.error("SAVE ERROR:", e);
              stopSaving("Save failed. Your work remains in this tab. Export it before reloading.");
            }
          });
        }
      });
    }

    const root = ReactDOM.createRoot(document.getElementById("app"));
    root.render(React.createElement(App));
  </script>
</body>
</html>
  `);
});

// ---------- LOAD ----------
app.get("/load", (req, res) => {
  try {
    const raw = fs.readFileSync(FILE, "utf-8");
    const data = JSON.parse(raw);

    return res.set("ETag", revision(raw)).json({
      elements: Array.isArray(data.elements) ? data.elements : [],
      appState: data.appState || {},
      files: data.files || {},
      libraryItems: Array.isArray(data.libraryItems) ? data.libraryItems : [],
    });
  } catch (e) {
    console.error("LOAD ERROR:", e);
    return res.sendStatus(500);
  }
});

// Both routes compare against disk, including changes made outside this server.
app.post(["/save", "/save-library"], (req, res) => {
  try {
    const expected = req.get("If-Match");
    if (!expected) {
      return res.status(428).send("A board revision is required. Export unsaved work before reloading this tab.");
    }
    const raw = fs.readFileSync(FILE, "utf-8");
    if (expected !== revision(raw)) {
      return res.status(409).send("The board changed. Reload before saving.");
    }
    const existing = JSON.parse(raw);
    const data = req.path === "/save-library"
      ? { ...existing, libraryItems: req.body.libraryItems || [] }
      : { ...req.body, libraryItems: existing.libraryItems || [] };
    const next = JSON.stringify(data, null, 2);
    const tmp = FILE + ".tmp";
    // Keep compare/write synchronous so requests cannot interleave in this server.
    fs.writeFileSync(tmp, next);
    // Recheck after serialization and writing to catch external edits during that work.
    // ponytail: external writers can still race the final rename; strict exclusion needs cooperating writers.
    if (expected !== revision(fs.readFileSync(FILE, "utf-8"))) {
      fs.unlinkSync(tmp);
      return res.status(409).send("The board changed. Reload before saving.");
    }
    fs.renameSync(tmp, FILE);
    res.set("ETag", revision(next)).sendStatus(200);
  } catch (e) {
    console.error("SAVE ERROR:", e);
    res.sendStatus(500);
  }
});

findAvailablePort().then((port) => {
  app.listen(port, () => {
    console.log(`${FILE}`);
    console.log(`http://localhost:${port}`);
  });
});
