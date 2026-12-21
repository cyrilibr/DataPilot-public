# Intelligence OS opportunities (not implemented)

Source: independent audit DP-04D.3 at baseline `f5741a4`. DP-04D.4 fixed the targeted defects only. The items below are
larger changes reserved for the final redesign. None of them is built, and none changes a frozen forecasting result.

Ground rules for all of them: keep the frozen protocol, the validation versus exploratory-tail separation, and the
historical-only wording. Never clip or hide uncertainty intervals. Never claim a forecast of future demand.

| # | Opportunity | What it adds | Notes and constraints |
|---|---|---|---|
| 1 | Coordinated model comparison | Pick two or more models; the leaderboard, fold chart, lead chart and sensitivity chart all update together | Needs a shared selection state. Overlaid bands need a clear cap, for example two models, to stay readable |
| 2 | Model by horizon matrix | A heat table of MAE or skill for every model at each of the 8 leads, ranked, click a cell to open that model and lead | Data already exists in `by_lead` for every model. Colour must be paired with the number and a sequential, colour-safe scale |
| 3 | Interactive rolling-origin timeline | A timeline of cutoffs you can scrub, showing the training window, the 8-week target and the interval for each fold | Observed weeks after a cutoff are already known, so the view must keep saying nothing here is a projection |
| 4 | Contextual evidence inspector | A side panel that shows the exact numbers, configuration and provenance behind whatever is selected (a fold, a week, a table row) | Replaces the bottom-of-page inspector. Must stay keyboard reachable and not trap focus |
| 5 | Failure investigation | Rank the worst weeks by residual, link each to its fold, lead and whether the actual fell inside the band, and show the December 2017 spike in context | Describe what happened, never assert a cause (the current text already says "does not establish why") |
| 6 | Sticky context bar | Run, split, model and fold stay visible while scrolling the long Lab page | Must not cover content on mobile or at 400% zoom (WCAG 1.4.10, 2.4.11) |
| 7 | URL-persisted analysis state | Model, split, fold, compared models and theme in the URL so a view can be shared and restored | Validate every parameter against the known lists. Ignore unknown values, never trust them |
| 8 | Band-width control | A toggle to focus the y-axis on the actuals while the intervals stay drawn (for example a clipped view with an explicit "bands extend beyond" marker) | The fold 6 to 9 bands reach about 0 to 3,700 and flatten the actual line. Any clipping must be visible and reversible |
| 9 | Data freshness | A header chip with publication time and run age, and a clear stale state | Needs the API to expose a publication time for the Lab run; today only the dataset has one. A contract change, so ask first |
| 10 | Overview deltas | Compare each KPI with the previous period of equal length | Needs a second summary request or a contract addition. Ask before changing the contract |

Suggested order: 2 and 8 (small, high value), then 6 and 7 (navigation foundation), then 1, 3, 4 and 5.
