# </recode> — workbench

A browser-based, mobile-first coding workbench with GitHub integration, a live
Playwright browser, local editor surfaces, provider configuration, and a
RADARMatrix bridge.

The product name is **`</recode>`** — the slash renders in red.

## Structure

```
workbench/
  index.html          app shell
  app.css             responsive styling and design tokens
  app.js              editor, explorer, tabs, panes, settings and palette
  model-catalogue.js  model/provider catalogue
  radarmatrix.js      RADARMatrix project and agent bridge
  live-browser.js     live Playwright browser surface
  server/
    live_browser.py   Playwright server
    radar_gateway.py  reference RADARMatrix gateway
```

## Run it

The page is static; open `index.html` over HTTP (not `file://`).

```bash
cd workbench && python3 -m http.server 8899
```

The live browser service is optional:

```bash
pip install aiohttp playwright
python3 -m playwright install chromium
LB_PORT=8788 LB_TOKEN=devtok python3 server/live_browser.py
```

Then open **Browser → Live browser server** in the workbench.

## AI and execution authority

- RADARMatrix is the authoritative agent brain for project reasoning.
- Provider configuration is an explicit local integration setting; credentials
  must not be embedded in the browser bundle or committed to source control.
- Agent tools that modify files, run commands, publish, or otherwise cause
  consequential effects must pass through the reCODE approval and execution
  boundary.
- Public agent definitions and remote executable registries are not trusted
  automatically. Only reviewed, pinned definitions may be enabled.

## Visual system

The workbench palette is defined by semantic CSS custom properties in
`app.css`: near-black canvas and surfaces, white primary text and active
controls, and reserved green, amber, and red status colors. File/language
icons in `icons/material/` retain their upstream MIT license and attribution.
