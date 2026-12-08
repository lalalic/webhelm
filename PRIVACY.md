# Browser Workspace Privacy Policy

Browser Workspace is a Chrome extension that manages named tab-group workspaces and reusable tab pools inside the user's browser.

## Data handling

Browser workspace configuration and browsing content remain local. WebHelm sends limited pseudonymous product statistics to its Commerce Cloud service as described below.

The extension uses Chrome's local extension storage only to keep workspace configuration and local lease metadata needed to restore and manage workspaces. This information stays in the user's browser profile.

The extension may read tab identifiers, URLs, tab-group membership, navigation-target relationships, and related browser state only as needed to create, group, navigate, reuse, release, or reclaim workspace tabs. This information is processed locally and is not transmitted to an external service.

Browser Workspace does not collect personally identifiable information, authentication information, financial information, health information, personal communications, location data, website content, or browsing content for external storage or analytics.

## Anonymous product statistics

WebHelm installations automatically report a randomly generated installation UUID, cumulative counts of every Action invocation except heartbeat (public Official/Public names when supported, otherwise an anonymous aggregate; private/local and overridden names are never uploaded), at Runtime startup (when due) and approximately every 15 minutes, even when no Idle page is open. Failed uploads are retried automatically. Anonymous ad assignment tokens and display event IDs are also uploaded. The same UUID is used to allocate one ad per server-defined day. No page contents, browsing URLs, Action inputs, account identities, payment data or wallet balances are included in the statistics payload. The server receives network requests; the persistent UUID is pseudonymous rather than a guarantee of anonymity.

Local daily counts use the device calendar date and are not uploaded separately. The Idle page shows local and publicly reported aggregate totals; both pages read the same local counters. Action statistics and advertisement reporting are automatic without application-level switches. Official default images require no installation identifier. Run `webhelm stats status` to inspect synchronization. Previously reported totals remain. The environment override `WEBHELM_STATS_DISABLED=1` prevents test/isolated installations from reporting.

## Optional Action feedback

Help improve Actions is off by default. Explicitly enabling the updated setting allows newly generated Official Action bug and recovery summaries (including the public Action name, signed bundle version and recovery verification status) to be sent to Commerce Cloud and recorded as GitHub issues visible to repository maintainers. Local Action proposals, inputs, raw logs, file paths and page content are not sent. Automated filtering rejects common sensitive patterns but cannot guarantee that free-text summaries contain no private information. Previously enabled local-only settings do not authorize sharing; toggle off and back on to opt in. Disabling prevents future submissions, not removal of previously created issues.

## Remote code

Browser Workspace does not execute remote JavaScript or WebAssembly. All extension code is packaged with the extension.

## Contact

Questions about this privacy policy may be submitted through the Browser Workspace GitHub repository.
