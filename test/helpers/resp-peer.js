"use strict";

// Calls onCommand(words, args, raw) for each complete RESP command (an array of bulk strings) that a
// fake Redis peer receives. Bytes are buffered per socket, so a command split over TCP chunks
// is dispatched once it is complete. words are lower-case; args keep the original case; raw is
// the command's bytes, for a proxy that forwards it.
function onCommands(socket, onCommand) {
  let pending = Buffer.alloc(0);
  socket.on("data", (chunk) => {
    pending = Buffer.concat([pending, chunk]);
    for (;;) {
      const parsed = parseCommand(pending);
      if (!parsed) {
        return;
      }
      const raw = pending.subarray(0, parsed.length);
      pending = pending.subarray(parsed.length);
      onCommand(
        parsed.args.map((w) => w.toLowerCase()),
        parsed.args,
        raw
      );
    }
  });
}

// One "*<n>\r\n($<len>\r\n<bytes>\r\n){n}" command at the start of buf, or null if incomplete.
function parseCommand(buf) {
  let pos = 0;
  const line = () => {
    const end = buf.indexOf("\r\n", pos);
    if (end < 0) {
      return null;
    }
    const text = buf.toString("latin1", pos, end);
    pos = end + 2;
    return text;
  };
  const head = line();
  if (head === null) {
    return null;
  }
  const args = [];
  for (let n = Number(head.slice(1)); n > 0; n--) {
    const size = line();
    if (size === null) {
      return null;
    }
    const len = Number(size.slice(1));
    if (buf.length < pos + len + 2) {
      return null;
    }
    args.push(buf.toString("utf8", pos, pos + len));
    pos += len + 2;
  }
  return { args, length: pos };
}

module.exports = { onCommands, parseCommand };
