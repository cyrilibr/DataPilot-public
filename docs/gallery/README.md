# Product gallery

Screenshots of the V1.0.0 application captured on 2026-12-21. The gallery covers all seven workspaces, dark mode, mobile and selected evidence panels.

## Read these honestly

- Every screenshot is the **built-in mock mode** of the unchanged V1.0.0 frontend, on **verified synthetic fixtures**. No backend, database or Docker container was running.
- The numbers are therefore fixture values. They are **not** the Olist release results. In particular the Forecasting Lab images show a six-fold synthetic fixture, not the nine-fold Olist run behind the figures in the [README](../../README.md#verified-at-release) and [engineering evidence](../ENGINEERING_EVIDENCE.md).
- The synthetic-data and fixture-replay labels are untouched. The `synthetic_label_in_frame` field in [`manifest.json`](manifest.json) says whether a label is visible in each frame. Where it is `none` or `implicit`, always add a caption that says "synthetic fixture" wherever the image is reused.
- The AI Copilot is a **recorded fixture replay**. Live Copilot is not enabled in V1.

![Contact sheet of all 22 screenshots](contact-sheet.png)

*Contact sheet: all screenshots, labelled with their file, theme, resolution and label status.*

## Using these assets

- Desktop screenshots are 2880 by 1800 px (1440 by 900 at 2x). The mobile screenshot is 780 by 1688 px (390 by 844 at 2x). PNG, lossless, unedited.
- [`manifest.json`](manifest.json) records, for each asset, the file, source commit, workspace and route, data mode, theme, viewport, resolution, application state, capture date and intended destination, plus alt text, caption and a SHA-256 for integrity.
- Re-create any frame with the route in the manifest against `vite preview` of the V1.0.0 frontend in its default mock mode, a 1440 by 900 viewport at 2x, and the scroll offset in `application_state`. The page scrollbar was hidden at capture time with an injected style rule so the layout is exactly 1440 px wide; no application file was changed.
- For Remotion, copy this folder (or symlink it) and read `manifest.json` for sizes. For the diagrams, use the SVG for editable vector work and the PNG for slides.

## Strongest screenshots and intended use

| Image | Use it for | Caption rule |
|---|---|---|
| [`hero/overview-light.png`](hero/overview-light.png) | README hero, portfolio page header, LinkedIn post image | The frame shows the "Synthetic demo data" chip. Keep it uncropped. |
| [`hero/landing-product-scene-light.png`](hero/landing-product-scene-light.png) | Remotion and video intro, LinkedIn carousel cover | Landing artwork. Do not present its figures as results. |
| [`workspaces/forecasting-lab-light.png`](workspaces/forecasting-lab-light.png) | README, forecasting slide | No fixture banner in frame. Always say "synthetic fixture, historical evaluation". Never place next to the Olist figures (216.08 against 249.14) without saying they differ. |
| [`workspaces/copilot-fixture-answer-light.png`](workspaces/copilot-fixture-answer-light.png) | README, governed-SQL slide | Say "recorded fixture replay". Live Copilot is not enabled in V1. |
| [`detail/engineering-runs-light.png`](detail/engineering-runs-light.png) | README, orchestration slide | Fixture scenario `active_run_held`; say so. |
| [`detail/quality-check-inspector-light.png`](detail/quality-check-inspector-light.png) | README, data-quality slide | Say "synthetic execution fixture": the 59-check inventory is real, the results shown are not. |
| [`dark/overview-dark.png`](dark/overview-dark.png) | Dark-theme carousel slide, Remotion theme cut | Same label as the light Overview. |
| [`mobile/overview-mobile-light.png`](mobile/overview-mobile-light.png) | Responsive-design slide, phone-frame composition | Synthetic demo data chip is visible. |
| [`alternative-states/monitoring-degraded-unavailable-light.png`](alternative-states/monitoring-degraded-unavailable-light.png) | "Honest states" slide | Say the Copilot tile "Configured" is a fixture-only state; a stock V1 install reports "Not activated". |

The other frames are for the gallery, slides and video detail shots. They follow the same rules: caption them as synthetic fixtures.

## Hero

The strongest single frames. The first is the recommended README hero.

### overview light

![DataPilot Executive overview in the light theme: seven KPI cards headed by R$1,397,021 delivered merchandise GMV, above daily GMV and order-volume charts, labelled Synthetic demo data.](hero/overview-light.png)

Executive overview, mock mode on the built-in synthetic fixture. The figures are synthetic, not the Olist release results.

*Executive overview, `/app?theme=light&still&copilot=fixture#overview`. Default 90-day range, GMV plotted, evidence panel closed, scroll 0. Label in frame: explicit. Destination: README hero; LinkedIn; Remotion; Figma*

### landing product scene light

![DataPilot landing page showing a product window with the Executive overview and a Copilot panel replaying the question "How did sales move this quarter?", labelled Fixture only and Synthetic fixture.](hero/landing-product-scene-light.png)

Landing page product scene. The Copilot answer is a recorded fixture replay on synthetic data.

*Landing page, `/?theme=light&still`. Landing scene: product window with the Overview and a Copilot panel replaying a recorded answer. Scroll 782. Label in frame: explicit. Destination: LinkedIn cover; Remotion product scene; Figma*

### landing hero light

![DataPilot landing page hero in the light theme: the headline "See your sales and the data behind key figures", an example question box and a layered horizon chart.](hero/landing-hero-light.png)

Landing hero. A fixture-only demo on deterministic synthetic data.

*Landing page, `/?theme=light&still`. Landing hero with the example question box and the layered horizon artwork. Scroll 0. The product window title bar peeks in at the bottom edge by design. Label in frame: explicit. Destination: Remotion opening; LinkedIn carousel cover*

## Workspaces

One frame per workspace, in the light theme, framed identically (1440 by 900 CSS pixels at 2x). The Overview is the README hero above.

### forecasting lab light

![DataPilot Forecasting Lab in the light theme: a historical forecast chart with an 80% interval band and fold origins, the selected model LightGBM with MAE 19.9, and visible warnings that this is a historical evaluation on a synthetic fixture.](workspaces/forecasting-lab-light.png)

Forecasting Lab on the synthetic fixture (6 folds). These are not the release-run Olist results.

*Forecasting Lab, `/app?theme=light&still&copilot=fixture#forecasting`. Validation split, LightGBM selected, evidence panel open, scroll 0. Fixture values: MAE 19.9 against naive 20.9. Label in frame: explicit. Destination: README; LinkedIn; Remotion*

### copilot fixture answer light

![DataPilot AI Copilot answering "Show GMV by day" from a recorded fixture, with a three-point chart and an evidence panel stating "Recorded fixture: Illustrative ... Not a live answer".](workspaces/copilot-fixture-answer-light.png)

AI Copilot fixture replay. Recorded responses on synthetic data; no model runs and nothing is sent.

*AI Copilot, `/app?theme=light&still&copilot=fixture#copilot`. Example "Show GMV by day" chosen, Ask pressed, evidence panel open. Scroll 790. Label in frame: explicit. Destination: README; LinkedIn; Remotion*

### engineering studio light

![DataPilot Data Engineering Studio showing a matched publication, independent observation timestamps and the publication and attribution section, labelled Fixture data: synthetic operations evidence.](workspaces/engineering-studio-light.png)

Data Engineering Studio, healthy default scenario on a synthetic operations fixture.

*Data Engineering Studio, `/app?theme=light&still&copilot=fixture#engineering`. Scenario `healthy (default)`. Matching publication across health and pipeline, independent observation timestamps, evidence panel open. Scroll 0. Label in frame: explicit. Destination: Gallery; Remotion*

### quality center light

![DataPilot Data Quality Center showing publication evidence for an exact dataset version, with 59 of 59 declared checks passed in the overview, labelled Fixture data: synthetic execution evidence.](workspaces/quality-center-light.png)

Data Quality Center. The 59-check inventory is real; the execution results shown are a synthetic fixture.

*Data Quality Center, `/app?theme=light&still&copilot=fixture#quality`. Scenario `retained (default)`. Publication evidence with the exact dataset version, evidence digest and invocation id, then the start of the quality overview. Scroll 0. Label in frame: explicit. Destination: Gallery; Remotion*

### system monitoring light

![DataPilot System Monitoring in a healthy state: four independent observation timestamps, overall readiness Ready, database and publication checks observed.](workspaces/system-monitoring-light.png)

System Monitoring, healthy default scenario on a synthetic operations fixture.

*System Monitoring, `/app?theme=light&still&copilot=fixture#monitoring`. Scenario `healthy (default)`. Independent observation timestamps, System readiness "Ready" and the Published dataset card. Scroll 0. Label in frame: explicit. Destination: Gallery; Remotion*

### data catalog lineage light

![DataPilot Data Catalog filtered to the gold layer, with gold.daily_kpis selected and a one-hop lineage view of two upstream objects and one downstream view.](workspaces/data-catalog-lineage-light.png)

Data Catalog on a generated catalog fixture; no warehouse was observed.

*Data Catalog, `/app?theme=light&still&copilot=fixture#catalog?layer=gold&object=gold.daily_kpis`. Gold layer filtered (10 objects), gold.daily_kpis selected, one-hop lineage: 2 upstream, 1 downstream. Scroll 0. Label in frame: explicit. Destination: Gallery; Remotion*

## Detail views

Scrolled or selected states that show how each workspace backs a number with evidence.

### overview categories evidence light

![DataPilot Product categories table with the top category Home furnishings selected and an evidence panel showing its definition, rank, GMV and dataset version.](detail/overview-categories-evidence-light.png)

Product categories with the evidence panel, on the synthetic fixture.

*Executive overview, `/app?theme=light&still&copilot=fixture#overview`. Home furnishings row selected in Product categories; evidence panel open with definition and raw evidence. Scroll 760. Label in frame: explicit. Destination: Gallery; Remotion*

### forecasting fold evidence light

![DataPilot Forecasting Lab model comparison matrix ranking seven models by pooled MAE and error per week ahead, with a per-fold results table for LightGBM.](detail/forecasting-fold-evidence-light.png)

Model comparison and per-fold evidence from the synthetic Forecasting Lab fixture. Caption this as synthetic.

*Forecasting Lab, `/app?theme=light&still&copilot=fixture#forecasting`. Model comparison matrix of seven models by weeks ahead, plus expanded Fold results for the selected model. Evidence panel closed. Scroll 640. Label in frame: none. Destination: Gallery; Remotion. Always caption as synthetic fixture.*

### copilot query inspector light

![DataPilot Copilot evidence inspector showing the read-only SQL against gold.v_daily_kpis with bound parameters, headed "No request was made. This recorded response was replayed in this browser".](detail/copilot-query-inspector-light.png)

Copilot query and evidence inspector. The SQL is displayed, not executed.

*AI Copilot, `/app?theme=light&still&copilot=fixture#copilot`. Same answer as the Copilot workspace image, with "Show raw requests" expanded and the panel scrolled to the bound SQL. Scroll 790. Label in frame: explicit. Destination: Gallery; Remotion*

### engineering runs light

![DataPilot Pipeline runs list with six runs across running, succeeded, interrupted, cancelled and failed states, and the failed Run #2 selected with its error class dbt_exit_1 and run details.](detail/engineering-runs-light.png)

Pipeline run history. The active_run_held fixture scenario, on synthetic data.

*Data Engineering Studio, `/app?theme=light&still&copilot=fixture&scenario=active_run_held#engineering?run=2`. Scenario `active_run_held`. Six runs in the recent window (running, succeeded, interrupted, cancelled, failed); failed Run #2 selected with its run details. Scroll 1570. Label in frame: explicit. Destination: README; Gallery; Remotion*

### engineering stage attempts light

![DataPilot stage attempts table for a failed run: ingest attempt 1 timed out, ingest attempt 2 succeeded as a retry, publish attempt 1 failed; below it the historical dbt build evidence.](detail/engineering-stage-attempts-light.png)

Stage attempts and dbt build evidence. The active_run_held fixture scenario, on synthetic data.

*Data Engineering Studio, `/app?theme=light&still&copilot=fixture&scenario=active_run_held#engineering?run=2`. Scenario `active_run_held`. Chronological stage attempts for failed Run #2 (ingest timed out, ingest retry succeeded, publish failed) and the historical dbt build evidence. Scroll 2452. Label in frame: explicit. Destination: Gallery; Remotion. Composition is weaker (empty left column).*

### quality summary light

![DataPilot Data Quality Center overview: 59 of 59 declared checks passed, a status breakdown and nine quality dimensions each fully passed.](detail/quality-summary-light.png)

Quality overview. The execution results are a synthetic fixture.

*Data Quality Center, `/app?theme=light&still&copilot=fixture#quality`. Scenario `retained (default)`. Quality overview (59 of 59 passed), status breakdown and the nine dimension cards. Scroll 505. Label in frame: none. Destination: Gallery; Remotion. Always caption as synthetic fixture.*

### quality check inspector light

![DataPilot Quality Center check list with the cohorts check selected and an inspector showing its definition, expected condition of 0 failing rows, observed result and retained evidence.](detail/quality-check-inspector-light.png)

Check inspector with retained evidence, on a synthetic execution fixture.

*Data Quality Center, `/app?theme=light&still&copilot=fixture#quality?check=dq.dbt.cohorts`. Scenario `retained (default)`. Check list with "cohorts" selected and its inspector: definition, expected condition, observed result, evidence reference and digest. Scroll 1324. Label in frame: implicit. Destination: README; Gallery; Remotion*

### monitoring subsystems light

![DataPilot Component health showing six subsystems: Database OK, Published dataset Observed, Data Catalog Loaded, Quality inventory Loaded, Forecasting Lab Available and AI Copilot Not activated.](detail/monitoring-subsystems-light.png)

Component health, healthy scenario. AI Copilot is shown as Not activated, neither healthy nor failed.

*System Monitoring, `/app?theme=light&still&copilot=fixture#monitoring`. Scenario `healthy (default)`. Component health: six subsystems, with AI Copilot reported as Not activated. Scroll 790. Label in frame: explicit. Destination: Gallery; Remotion*

## Dark theme

Dark-theme counterparts for the same compositions.

### overview dark

![DataPilot Executive overview in the dark theme with a teal accent: KPI cards, a daily GMV area chart and an order-volume bar chart, labelled Synthetic demo data.](dark/overview-dark.png)

Executive overview, dark theme, on the synthetic fixture.

*Executive overview, `/app?theme=dark&still&copilot=fixture#overview`. Dark theme counterpart of the hero. Scroll 0. Label in frame: explicit. Destination: LinkedIn; Remotion; Figma*

### forecasting lab dark

![DataPilot Forecasting Lab in the dark theme: a historical forecast chart with an 80% interval, the selected model LightGBM and the historical-evaluation warnings.](dark/forecasting-lab-dark.png)

Forecasting Lab, dark theme, on the synthetic fixture.

*Forecasting Lab, `/app?theme=dark&still&copilot=fixture#forecasting`. Dark theme counterpart of the Lab hero, evidence panel open. Scroll 0. Label in frame: explicit. Destination: LinkedIn; Remotion; Figma*

### landing hero dark

![DataPilot landing page hero in the dark theme: the headline "See your sales and the data behind key figures" over a starfield and a teal layered horizon chart.](dark/landing-hero-dark.png)

Landing hero, dark theme. A fixture-only demo on deterministic synthetic data.

*Landing page, `/?theme=dark&still`. Dark landing hero with a starfield, a moon and the layered horizon. Scroll 0. The product window title bar peeks in at the bottom edge by design. Label in frame: explicit. Destination: Remotion opening; LinkedIn cover*

## Mobile

The responsive layout at 390 by 844 CSS pixels.

### overview mobile light

![DataPilot Executive overview on a 390 by 844 mobile viewport: stacked filters and KPI cards, headed by R$1,397,021 delivered merchandise GMV, labelled Synthetic demo data.](mobile/overview-mobile-light.png)

Executive overview, mobile layout, on the synthetic fixture.

*Executive overview, `/app?theme=light&still&copilot=fixture#overview`. Responsive layout: header, filters stacked, then KPI cards in two columns. Scroll 0. Label in frame: explicit. Destination: README (optional); LinkedIn; Remotion*

## Alternative states

A supported application state that shows how the product reports a problem. It is the product behaving honestly, not an error.

### monitoring degraded unavailable light

![DataPilot Component health in a degraded scenario: Data Catalog Unavailable, Forecasting Lab Stale, with the note that no composite health score is computed.](alternative-states/monitoring-degraded-unavailable-light.png)

Honest degraded state: unavailable and stale subsystems are never collapsed into healthy. The AI Copilot tile (Configured) is a fixture state; a stock V1 install reports Not activated, because no live Copilot executor exists in V1.

*System Monitoring, `/app?theme=light&still&copilot=fixture&scenario=degraded#monitoring`. Scenario `degraded`. Honest unavailable states: Data Catalog Unavailable, Forecasting Lab Stale. The AI Copilot tile reads Configured, a fixture-only state: a stock V1 install reports Not activated. Scroll 790. Label in frame: explicit. Destination: Gallery; Remotion; LinkedIn (honest-states slide)*

## Architecture

The four approved diagrams as editable Mermaid source, with exported SVG and high-resolution PNG. The Mermaid source in `README.md` and [`docs/ARCHITECTURE_DIAGRAMS.md`](../ARCHITECTURE_DIAGRAMS.md) remains the source of truth; GitHub renders those directly. Claim-to-code tables for each diagram are in that document.

| Diagram | Source | SVG | PNG |
|---|---|---|---|
| A. System overview | [`.mmd`](architecture/A-system-overview.mmd) | [`.svg`](architecture/A-system-overview.svg) | [`.png`](architecture/A-system-overview.png) (2904x3750) |
| B. Publication and orchestration | [`.mmd`](architecture/B-publication-orchestration.mmd) | [`.svg`](architecture/B-publication-orchestration.svg) | [`.png`](architecture/B-publication-orchestration.png) (2982x7248) |
| C. Forecasting Lab lifecycle | [`.mmd`](architecture/C-forecasting-lab-lifecycle.mmd) | [`.svg`](architecture/C-forecasting-lab-lifecycle.svg) | [`.png`](architecture/C-forecasting-lab-lifecycle.png) (2652x6075) |
| D. Governance and access boundaries | [`.mmd`](architecture/D-governance-access-boundaries.mmd) | [`.svg`](architecture/D-governance-access-boundaries.svg) | [`.png`](architecture/D-governance-access-boundaries.png) (4140x2790) |

![A. System overview: Olist archive to Bronze, Silver and Gold, the governed API and the frontend, with the Lab publisher.](architecture/A-system-overview.png)

![D. Governance and access boundaries: Database roles and their privileges, the approved Gold views, the API and the Copilot guard chain.](architecture/D-governance-access-boundaries.png)

Diagrams B and C are tall and are linked above rather than embedded.

## Sizes

About 29 MB in total. The two landing-page frames are the largest (4 to 5 MB each) because of the layered artwork.

## Launch graphics

The [README banner](launch/datapilot-banner.png) and [animated preview](launch/datapilot-preview.gif) are composed from the same mock-mode interface, on synthetic fixtures, and are not listed in `manifest.json`. Like the rest of the gallery, they are outside the [code licence](../../LICENSE).
