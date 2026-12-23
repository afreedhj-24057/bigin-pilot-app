# Bigin Pilot (v1.0.0)

Build on a running BiginClient screen, turn your edits into a brief for Claude.

## Install
1. Unzip this folder anywhere permanent, for example `~/Tools`. It does not need to be near your code.
2. Chrome: `chrome://extensions` -> turn on Developer mode -> **Load unpacked** -> pick the `extension` folder.
3. Open your BiginClient screen and click the Bigin Pilot icon (or Alt+Shift+L). Bigin Pilot opens in Chrome's side panel beside the page, so it never covers the app.

## Update
Open **Settings > About Pilot**. Bigin Pilot checks for a new version in the background (at most every 6 hours) and puts a dot on the settings button when one is out. Click **Update to x.y.z**: the launcher downloads the release, checks its size and SHA-256 against the feed, swaps the `extension`, `server` and `launcher` folders (the old ones stay in `.previous/`), and Chrome reloads the extension. Running Pilot servers are stopped and start again on the new code when you pick a project.

This needs the launcher installed (`node launcher/bin/install-host.js`). Versions before 1.1.0 have no update button, so install the first update by hand. The feed address can be changed per machine with `updateFeed` in `~/.bigin-copilot/config.json`, or `BIGIN_PILOT_UPDATE_FEED`.

**Releasing:** `node scripts/release.mjs 1.1.0 --note "What changed"` bumps the version everywhere, builds `updates/Bigin-Pilot-1.1.0.zip` and rewrites `updates/production.json`. Attach the zip to a GitHub release tagged `v1.1.0` first, then publish `updates/production.json` to the website at `https://bigin-studio.onslate.in/bigin-pilot/updates/production.json` (the address the launcher reads). Publish the feed last: it must never point at a zip that is not downloadable yet. Add `--required-below x.y.z` to make older versions show "no longer supported".

## Use
Bigin Pilot sits in Chrome's side panel beside your page, with three tabs.

**Design**
- The element picker works only on this tab. On Chat and Changes the page behaves normally.
- Click anything on the page to select it. The picker takes the exact element under the pointer, like the browser's inspector, so small parts such as an icon button inside a row can be picked on their own. Hold **Alt (Option)** to pick the whole control or row instead. A green box with a toolbar appears (drag handle, delete). Hovering shows a cyan outline. Clicking never starts a drag. To move an element, drag the handle on the selection toolbar; a green line shows where it will land. While you edit, the app's own drag and drop is switched off. Double-click text to retype it.
- The bar under the tabs has arrows for parent, first child, previous and next element, the element's tag, class and size, and undo/redo.
- **Design** sub-tab: Layout, Text, Fill, Border and Appearance, plus the **Design system**: the design tokens (CSS classes) of the selected element only. Click one to take it off, or search the page's classes to add one; the brief tells Claude to use that existing class instead of writing new CSS.
- **Edits** sub-tab: every style and class change on this element (click × to undo one), the label (pre-filled with the element's current text), the on-click action and a note for the developer.

**Changes**
- The list of changes grouped by page region, the history (click a step to go back or forward), and the brief for Claude with Copy / Download.

**Chat**
- The chat talks to the local Pilot server in `server/`, which runs Claude Code in your BiginClient checkout. Claude edits the real files; the page reloads through your dev server.
- Once, in a terminal: `node launcher/bin/install-host.js` (registers the launcher with Chrome; the extension id is fixed by the `key` in `manifest.json`, see `EXTENSION_ID.txt`). Then load `extension/` unpacked and reload the panel.
- The panel then lists your Bigin Studio projects. **Start Pilot** starts that project's server in the background (and it stays running); **Start dev server** asks Bigin Studio, if it is running, to start the project's Lyte server. Click the "Connected · project" chip to switch projects.
- Without the launcher you can start a server by hand: `node server/bin/copilot.js <project folder> --extension-id <id>`. The server hands its token only to that extension, and uses the first free port from 4545.
- It uses your own Claude Code sign-in. No API key is stored.
- Permission cards appear when Claude wants to edit a file or run a command: **Allow**, **Always allow** or **Deny**. The mode picker has the same four modes as Claude Code: **Manual** (asks before edits and most commands), **Accept edits**, **Plan** and **Auto** (runs what it judges lower-risk, blocks the rest, rarely asks). Auto is the default. The send button becomes **Stop** while Claude works.
- The clock button next to **New chat** lists the project's saved chats (the same ones Claude Code keeps in `~/.claude/projects/`, newest first). Pick one to see it again and carry on from where it stopped.
- Each message carries the brief from the Design and Changes tabs, so Claude knows what you changed. "Move to chat" just prepares a message.

**Footer**
- Design: the target button switches between selecting elements and using the app normally; **Move to chat** puts the brief into the chat; **Save changes** calls `LensChat.save` if you define it, and otherwise copies the brief for Claude.
- Chat: the chat box.
- Changes: no footer.

**Sessions**
- Edits and history live only for the session, in memory. They are never written to disk. Switching browser tabs keeps them; closing the panel discards them.
- The panel shows "Unsaved" while there are edits you have not copied or saved. Chrome's own close button on the side panel cannot be intercepted, so it may close without asking; the edits are discarded either way.

## Compile and hand over
In the **Changes** tab click **Copy for Claude**, then paste it into Claude in your BiginClient checkout.
Nothing else is needed: no terminal, no Node and no path to your code. Claude finds the files and asks about
anything unclear.

## Limits
- Existing routes and existing components only.
- Previews are simple stand-ins, not the real Lyte components.
- Page regions are known for module views, the app header and sidebar, and the Users settings page.
  Elsewhere the brief leaves the region out and asks Claude to confirm where the change goes.
- Elements without `data-zcqa` or an id are identified by tag and text, which is less reliable.
- The brief is instructions; Bigin Pilot itself does not generate or apply code.

## Letting Claude see the page

By default Claude only knows the page URL, the elements you select and your Design changes. In the chat box, open the model menu and choose **Let Claude see the page** (the Page section). Claude can then use four read-only tools on the tab you have open: `page_info`, `page_screenshot`, `page_read` and `page_element`. It cannot click, type or navigate. What it reads may include customer data on screen, so the setting is off until you turn it on.

### Letting Claude act on the page

With the eye switched on, Claude can also use `page_click`, `page_type`, `page_key`, `page_scroll` and `page_select`.
Each use shows an approval card in the chat (what, and which element) and runs only after **Allow once**. "Always allow" is offered for scrolling only.
Passwords, file pickers and links to other sites are refused. Claude cannot navigate to other pages.
