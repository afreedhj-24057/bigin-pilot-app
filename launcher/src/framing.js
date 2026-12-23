// Chrome native messaging framing: a 4-byte little-endian length, then that many bytes of UTF-8 JSON.
export const MAX_MESSAGE = 1024 * 1024;

export function encode(object) {
  const body = Buffer.from(JSON.stringify(object), 'utf8');
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length, 0);
  return Buffer.concat([head, body]);
}

// Reads exactly one framed message from a stream. Rejects on a bad length, bad JSON or a stream that ends early.
export function readOne(stream) {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const finish = (fn, value) => { stream.off('data', onData); stream.off('end', onEnd); stream.off('error', onError); fn(value); };
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length < 4) return;
      const length = buffer.readUInt32LE(0);
      if (length === 0 || length > MAX_MESSAGE) { finish(reject, new Error('Bad message length.')); return; }
      if (buffer.length < 4 + length) return;
      try { finish(resolve, JSON.parse(buffer.subarray(4, 4 + length).toString('utf8'))); } catch { finish(reject, new Error('Bad message JSON.')); }
    };
    const onEnd = () => finish(reject, new Error('Input ended before a full message.'));
    const onError = (error) => finish(reject, error);
    stream.on('data', onData);
    stream.on('end', onEnd);
    stream.on('error', onError);
  });
}
