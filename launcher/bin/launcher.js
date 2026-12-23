#!/usr/bin/env node
// Chrome native messaging host entry. Chrome starts this once per message, passes the caller's origin as argv[2]
// (chrome-extension://<id>/), writes one framed JSON message to stdin and reads one framed reply from stdout.
import { createLauncher } from '../src/launcher.js';
import { encode, readOne } from '../src/framing.js';

const origin = process.argv[2] || '';
const extensionId = /^chrome-extension:\/\/([a-p]{32})\/?$/.exec(origin)?.[1] || process.env.COPILOT_EXTENSION_ID || '';
const launcher = createLauncher({ extensionId });

let reply;
try { reply = await launcher.handle(await readOne(process.stdin)); } catch { reply = { ok: false, error: { code: 'BAD_MESSAGE', message: 'Could not read the message.' } }; }
process.stdout.write(encode(reply), () => process.exit(0));
