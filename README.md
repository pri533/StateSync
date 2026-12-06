# ResumeBoard

ResumeBoard is a research comparison workspace for SpectoV SNH'26, **SNH-WD-01 (StateSync Web)**. 

ResumeBoard lets a researcher start editing a chart in one browser session
and continue in another. It restores the chart title, selected metric,
highlighted model, and current editing step.

The demo uses sample UAV model results. For example, select Recall, change
the chart title, and open the workspace link in a second browser. The chart
reopens in Compose with those choices already applied.

If a session goes offline, its edits are stored locally. On reconnect,
changes to different fields merge automatically. If both sessions changed
the same field, the user chooses which version to keep

## Start locally

Requires Python 3.10 or newer. The application has no runtime package or external API dependencies.

```sh
python server.py
```

Open **http://localhost:8000**, then select **Create workspace**. Use **Device links** to copy the editor link into an incognito window or a separate browser profile. A read-only link is available in the browser that created the workspace.

Physical devices require a shared HTTPS URL. Deploy the included Dockerfile to a container host behind HTTPS, with a persistent writable volume at `/app/data`. The container listens on `PORT` (default 8000). `RESUMEBOARD_DB` can point to a different database file. Run one server instance against that volume. `GET /api/health` is the health-check route. The demo uses workspace links for access. Link expiration, rotation, and user accounts are outside this version. Apply host-side request limits before making it broadly public, and keep editor links private.

## Demo walkthrough

1. In the first browser, choose **Compose**, change the chart title and metric, select a model, then wait for **Synced**. Open the editor link in the second browser. Verify the title, metric, selected model and active step.
2. Take the first browser offline through DevTools after the service worker has installed. Edit its title and reload. The same draft should reopen. In the second browser, change the metric and wait for **Synced**. Bring the first browser back online. Both changes should appear.
3. Go offline in the first browser again. Set a different title on each browser. Let the second browser sync, reconnect the first, and choose one of the two versions in the conflict panel. Both browsers should converge on the chosen title.
4. Import your own JSON dataset in **Data**, compare two different models in **Compose**, and write a note in **Review**. Close or reopen the editor after syncing. Use the read-only link to confirm that a reviewer can inspect the synced state without changing it.
5. In **Review**, use **Download draft JSON** to export the current workspace. The starting benchmark numbers are illustrative. Import measured values before presenting research results.

The **Download JSON template** button provides a valid dataset. The schema is an array of 1–100 rows. Each row has a unique `model` name and numeric `map50`, `map5095`, `precision`, and `recall` fields in the range 0–1. The chart and comparison calculations run on the active dataset.

## How state survives

| Requirement | Implementation |
| --- | --- |
| Capture unfinished work | The browser journals draft text, notes, dataset, selected models, metric and active workflow step after every edit. It also tracks inspector visibility and normalized workspace scroll position. |
| Reload and crash recovery | A local journal holds the latest snapshot, queued changes, and the operation currently in flight. A service worker caches the application shell for reopening offline after it activates. Web Locks isolate open tabs on browsers that support them. |
| Cross-device recovery | Devices authenticate with generated 256-bit workspace keys and recover the latest synced snapshot through the HTTP API. SQLite persists state across server restarts. |
| Merge and conflict resolution | The server checks the base version of each field. Edits to independent fields merge automatically. Different values written to the same field require a choice between the local and synced versions. |
| Connection loss and retries | Requests time out and retry on polling or reconnect. Transactional operation receipts let a client retry a committed edit whose response was lost. |
| Permissions | Separate editor and viewer keys are verified by the API. Viewers can read workspace state and cannot write it. Only key hashes are stored in SQLite. Keys in share links use URL fragments and are sent to the API in an authorization header. |

Scroll restoration uses a percentage of the available scroll distance so it can adapt to different layouts. The server can recover only changes it has received. Edits made after a device disconnects stay in that device's journal until it reconnects. Offline reopening depends on an installed application shell and browser storage. A browser that clears site data also clears its pending local work. The workspace restores live model comparisons by recalculating them from the restored data and selections.

## Verification

```sh
python -m unittest discover -s tests -v
node tests/client_sync.cjs
```

The Python suite exercises the HTTP API, roles, independent and competing edits, operation retries, validation, and restart durability. The Node suite executes the application’s own client sync code against the real HTTP server with isolated browser-storage fixtures. It exercises reconnect, lost acknowledgments, offline journal recovery, late edits and storage-limit feedback.

For the full Chromium UI test, install Playwright for Python in a virtual environment, run `python -m playwright install chromium`, then run `python -m tests.browser_smoke`. Set `CHROMIUM` to use an existing compatible Chromium executable. This test opens separate desktop and mobile browser contexts and exercises service-worker-backed offline reload and real form controls.

## Submission summary

**Problem.** Researchers lose editing context when a connection drops or they switch devices.  
**Solution.** ResumeBoard restores a live chart editor, including its unfinished draft and workflow position, through a durable local journal and a versioned sync API.  
**Technology.** Python, SQLite, JavaScript, Canvas, browser storage, and a service worker. The runtime uses no external AI service. AI assistance was used in implementation and documentation.  
**Track.** [SpectoV SNH'26 Web Development](https://snh.hiringspectov.com/tracks/web-dev/).
