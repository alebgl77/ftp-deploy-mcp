# Interactive architecture notebook

[Français](./README.fr.md) | English

This single HTML guide documents the architecture, flows, evidence and roadmap of `ftp-deploy-mcp` in French and English. It works offline and makes no deployment calls.

The overview identifies source version 0.4.0 and its optional durable workflow. The
architecture views compare **Base: 10 tools** with **With stateDir: 14 tools**.
Both describe available configurations; the second is not a future architecture. Evidence
cards retain their own commit, run or artifact scope; historical pass counts are
not a fresh qualification of the current release. Current distribution links and
guarantees are maintained in the [README](../README.md) and [release guide](../docs/RELEASE.md).

## Diagrams and measurements

Open [the comparisons](https://alebgl77.github.io/ftp-deploy-mcp/?lang=en#benchmarks) or [the lost reply scenario](https://alebgl77.github.io/ftp-deploy-mcp/?lang=en&scenario=disconnect#flows).
The `scenario` parameter accepts `success`, `stale`, `disconnect` and `restore`. Playback starts on request. Arrows indicate direction and a cross marks a lost reply. Local steps show no transfer. The player stops when the tab is hidden and respects reduced motion preferences.

The README GIFs and HTML charts share the local measurements in `project-data.json`. The SFTP comparisons use versions 0.3.4 and 0.4.0, an 8 KiB read from a 1 MiB file and 32 verified transfers of 4 KiB each. The listing compares 50 French entries out of 500 with and without `compact` in 0.4.0. The numbers describe response sizes and checks. Transfer times and token counts depend on the environment.

Regenerate both GIFs with Python and Pillow from the repository root using `python -B scripts/visuals/render_measurements.py`. The sequence stops after 4.14 seconds. Values remain visible in every frame.

## Build and open

From the repository root, using Node 22, 24 or 26:

```sh
node scripts/build-guide.mjs
node scripts/build-guide.mjs --output ./enterprise-guide.html
```

Both commands rebuild `site/index.html`; the second also writes an identical copy to the requested path. Open the HTML directly in a browser (`file://`). No server, CDN or additional package is required. GitHub links require a connection when opened.

To validate documentation without rebuilding the tracked HTML:

```sh
node scripts/check-docs.mjs
node scripts/check-coherence.mjs
node scripts/build-guide.mjs --check
node --test test/build-guide.mjs
```

`--check` validates both locales and compares the expected HTML byte for byte with `site/index.html`, without writing any file. Missing or stale output fails the check; rebuild and review it before committing. The tests use isolated temporary fixtures to cover translation drift, escaped injection data, modified HTML and deterministic builds. These commands also run in CI and in both manual publication workflows before artifact preparation or registry publication. They require only Node and the checkout, with no browser or additional dependency.

`check-docs.mjs` discovers Markdown language pairs directly in the repository root, `docs`, `evaluations`, `site`, `assets/provenance` and `test/fixtures/transport`. A new document in these directories must have both versions and reciprocal language links. Add any new documentation directory to the script’s explicit list; discovery does not recurse into dependencies or private state. The canonical English `LICENSE` and its French translation are checked separately.

`check-coherence.mjs` compares runtime/package versions and tool counts, checks
local imports and source paths, and rejects broken or cyclic roadmap references.

## Languages and interactions

Choose **Français** or **English** in the navigation. French is the default. `?lang=en` or `?lang=fr` selects the initial language; otherwise a saved preference is used when browser storage is available. Storage failures do not prevent use.

Switching language preserves the architecture view, selected component, zoom, scenario, current step, search and filters. Search matches the active language. SVG, PNG, JSON and CSV exports follow that language. Print styles produce a PDF in the active language. Original image prompts are preserved verbatim, including their quoted source-language labels.

## Sources and updates

- `project-data.json`: matching `locales.fr` and `locales.en` content, base/durable tool counts, optional component flags, source revision, evidence, work packages, scenarios, commits and image provenance. Update both locales together and keep historical results scoped to their original revision.
- `i18n.json`: matching interface strings, accessible labels and export labels. `static` keys identify French text in the shared template; values contain each translation. `dynamic` entries use named placeholders.
- `guide.template.html`: one shared layout, styles and renderer. Data is inserted through `textContent`, without rendering untrusted HTML.
- `assets/architecture-cible.png` and `assets/architecture-target.png`: French and English deterministic illustrations of the optional durable workflow, produced by `scripts/visuals/render_brand_assets.py`; both are embedded in the output.
- `assets/architecture-cible.prompt.txt` and `assets/architecture-target.prompt.txt`: historical concept briefs. The data retains earlier concept prompts verbatim as design archives; these records do not describe production of the final deterministic images.
- `index.html`: generated output. Edit sources and rebuild; escaped JSON and base64 PNGs are embedded.
- `../scripts/build-guide.mjs`: deterministic assembly. Missing translations, inconsistent keys/array lengths, changed identifiers/statuses/numeric facts, unmatched placeholders, untranslated static labels and invalid image paths/signatures fail the build. Prose still requires bilingual editorial review.

Internal source links use the data's `head` commit; history entries keep their own revisions. API names, paths and identifiers are not translated. No real access configuration or secret is embedded. JSON export omits image base64 bytes but preserves provenance and localized status labels.

## Reading evidence

**Delivered** means the work package's criteria and evidence are documented. **In progress** denotes incomplete work; **Planned** describes a target addition. Progress counts delivered work packages without weighting their effort or promising a delivery date.

Scenarios are educational sequences, not executed tests. Durable workflow illustrations are not functional evidence. They require `stateDir`; rollback remains explicit and limited to durably acknowledged files. A passing CI does not by itself qualify autonomous production deployment or a multiuser service. Transfer guarantees depend on protocol/server capabilities, and process-local locks do not establish multiprocess exclusion.
