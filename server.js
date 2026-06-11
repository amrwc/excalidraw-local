import express from "express";
import fs from "fs";
import path from "path";
import net from "net";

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
    html, body, #app { height: 100%; margin: 0; }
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
  <div id="app"></div>
  <script type="module">
    import * as ExcalidrawLib from "https://esm.sh/@excalidraw/excalidraw@0.18.0/dist/dev/index.js?external=react,react-dom";
    import React from "https://esm.sh/react@19.0.0";
    import ReactDOM from "https://esm.sh/react-dom@19.0.0/client";

    const { Excalidraw, useHandleLibrary } = ExcalidrawLib;

    let saveTimeout = null;
    let libSaveTimeout = null;

    function debounce(fn) {
      clearTimeout(saveTimeout);
      saveTimeout = setTimeout(fn, 500);
    }

    function debounceLib(fn) {
      clearTimeout(libSaveTimeout);
      libSaveTimeout = setTimeout(fn, 500);
    }

    async function loadInitialData() {
      try {
        const res = await fetch("/load");
        return await res.json();
      } catch {
        return { elements: [], files: {}, appState: {}, libraryItems: [] };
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
            fetch("/save-library", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ libraryItems: items }),
            });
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

              fetch("/save", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(data),
              });
            } catch (e) {
              console.error("SAVE ERROR:", e);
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
    if (!fs.existsSync(FILE)) {
      return res.json({ elements: [], appState: {}, files: {} });
    }

    const raw = fs.readFileSync(FILE, "utf-8");
    const data = JSON.parse(raw);

    return res.json({
      elements: Array.isArray(data.elements) ? data.elements : [],
      appState: data.appState || {},
      files: data.files || {},
      libraryItems: Array.isArray(data.libraryItems) ? data.libraryItems : [],
    });
  } catch (e) {
    console.error("LOAD ERROR:", e);
    return res.json({ elements: [], appState: {}, files: {} });
  }
});

// ---------- SAVE (atomic) ----------
app.post("/save", (req, res) => {
  try {
    const existing = fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, "utf-8")) : {};
    const data = { ...req.body, libraryItems: existing.libraryItems || [] };
    const tmp = FILE + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, FILE);
    res.sendStatus(200);
  } catch (e) {
    console.error("SAVE ERROR:", e);
    res.sendStatus(500);
  }
});

// ---------- SAVE LIBRARY ----------
app.post("/save-library", (req, res) => {
  try {
    const existing = fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, "utf-8")) : {};
    existing.libraryItems = req.body.libraryItems || [];
    const tmp = FILE + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(existing, null, 2));
    fs.renameSync(tmp, FILE);
    res.sendStatus(200);
  } catch (e) {
    console.error("SAVE LIBRARY ERROR:", e);
    res.sendStatus(500);
  }
});

findAvailablePort().then((port) => {
  app.listen(port, () => {
    console.log(`${FILE}`);
    console.log(`http://localhost:${port}`);
  });
});
